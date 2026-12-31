"use client";

/**
 * Native WebSocket transport to the Cloudflare Worker + Durable Object
 * realtime server (~/workspace/free-deploy/campusevac-cloudflare), replacing
 * AWS AppSync Events. No card, no Git: the Worker deploys with
 * `npx wrangler deploy` from a local folder and lives on *.workers.dev.
 *
 * The public surface is deliberately the same one EventsNet already used
 * against AppSync — subscribe(channel, onEvent) / publish(channel, events,
 * volatile) / close() — so all lobby, role-draw and command logic above this
 * file is untouched. Channel strings keep their old shape and are translated
 * here into JSON frames:
 *
 *   /game/{code}/room|cmd  -> {type:"game:publish", channel, message} (acked)
 *   /game/{code}/*  (sub)  <- {type:"game:message", channel, message, from}
 *   /live/{code}/warden    -> {type:"live:warden", state} (volatile, 12 Hz)
 *   /live/{code}/presence  -> {type:"presence:ping", at} (server stamps from)
 *
 * The server needs an explicit room seat ("room:join") before it relays
 * anything, so the caller identifies itself via identify() before
 * subscribing. On every reconnect the seat is re-claimed and queued
 * non-volatile publishes are flushed; volatile publishes while offline are
 * dropped, exactly as with AppSync.
 *
 * NEXT_PUBLIC_REALTIME_URL may be https://…workers.dev or wss://…workers.dev;
 * both are normalised. The Socket.io variant of this adapter is kept beside
 * this file as events.socketio.fallback.ts.txt.
 */

const RAW_URL = process.env.NEXT_PUBLIC_REALTIME_URL?.trim().replace(/\/+$/, "") ?? "";

/** https://host — for /verify and /report fetches. */
export const REALTIME_HTTP_URL = RAW_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
/** wss://host — for the WebSocket itself. */
const REALTIME_WS_URL = RAW_URL.replace(/^https:/, "wss:").replace(/^http:/, "ws:");

const MAX_QUEUED = 50;
const MAX_RETRY_MS = 10_000;
const JOIN_ACK_TIMEOUT_MS = 8_000;

export interface Subscription {
  /** Resolves once the socket is open and the room seat is claimed. */
  ready: Promise<void>;
  close: () => void;
}

type ChannelKind = "game" | "warden" | "presence";

interface Subscriber {
  kind: ChannelKind;
  onEvent: (payload: unknown) => void;
  settle: { resolve: () => void; reject: (error: Error) => void } | null;
}

interface QueuedPublish {
  channel: string;
  events: unknown[];
}

const kindOf = (channel: string): ChannelKind =>
  channel.endsWith("/warden") ? "warden" : channel.endsWith("/presence") ? "presence" : "game";

let counter = 0;
const requestId = () => `${Date.now().toString(36)}-${(++counter).toString(36)}`;

/** One socket per drill. Reconnects with jittered backoff, re-claims its seat. */
export class EventsSocket {
  private ws: WebSocket | null = null;
  private joined = false;
  private closed = false;
  private attempts = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private identity: { code: string; participantId: string; name: string } | null = null;
  private readonly subscribers = new Set<Subscriber>();
  private readonly queue: QueuedPublish[] = [];
  private readonly pendingAcks = new Map<string, (ack: { ok?: boolean; reason?: string }) => void>();
  /** Set when the server refuses the seat (e.g. both seats already taken). */
  joinFailure: string | null = null;

  constructor() {
    if (!RAW_URL)
      throw new Error(
        "Realtime server is not configured: set NEXT_PUBLIC_REALTIME_URL before building (solo practice needs no server)",
      );
  }

  /** Must be called before subscribe/publish so the seat can be claimed. */
  identify(code: string, participantId: string, name: string) {
    this.identity = { code, participantId, name };
    if (!this.ws && !this.closed) this.open();
  }

  subscribe(channel: string, onEvent: (payload: unknown) => void): Subscription {
    const subscriber: Subscriber = { kind: kindOf(channel), onEvent, settle: null };
    const ready = new Promise<void>((resolve, reject) => {
      subscriber.settle = { resolve, reject };
    });
    this.subscribers.add(subscriber);
    if (this.joined) this.settle(subscriber, null);
    return {
      ready,
      close: () => {
        this.subscribers.delete(subscriber);
      },
    };
  }

  /** Volatile events (high-frequency snapshots) are dropped while offline instead of queued. */
  publish(channel: string, events: unknown[], volatile = false) {
    if (this.closed) return;
    if (!this.joined) {
      if (!volatile && this.queue.length < MAX_QUEUED) this.queue.push({ channel, events });
      return;
    }
    this.send(channel, events);
  }

  close() {
    this.closed = true;
    this.joined = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.subscribers.clear();
    this.queue.length = 0;
    this.pendingAcks.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      // Free the seat immediately; a plain disconnect keeps it for the
      // server's reconnect grace, which is only wanted for network drops.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "room:leave" }));
      ws.close();
    }
  }

  private open() {
    const code = this.identity?.code ?? "";
    const ws = new WebSocket(`${REALTIME_WS_URL}/ws?code=${encodeURIComponent(code)}`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws === ws) void this.claimSeat(ws);
    };
    ws.onmessage = (message) => {
      if (this.ws !== ws) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(message.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      this.receive(frame);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.reconnect();
    };
    ws.onerror = () => ws.close();
  }

  private async claimSeat(ws: WebSocket) {
    const identity = this.identity;
    if (!identity || this.closed) return;
    const ack = await this.request(ws, { type: "room:join", ...identity });
    if (this.closed || this.ws !== ws) return;
    if (!ack) {
      // No ack at all (timeout / socket died mid-claim) is NOT a room-full
      // rejection: the seat was never claimed, so recycle the socket and let
      // reconnect re-claim it instead of publishing into a seatless room.
      ws.close();
      return;
    }
    if (!ack.ok) {
      // e.g. room-full: subscriptions still resolve so EventsNet.join()
      // can surface the proper "full" failure instead of a timeout.
      this.joinFailure = ack?.reason ?? "room-full";
      this.joined = true;
      for (const subscriber of this.subscribers) this.settle(subscriber, null);
      this.queue.length = 0;
      return;
    }
    this.joinFailure = null;
    this.attempts = 0;
    this.joined = true;
    for (const subscriber of this.subscribers) this.settle(subscriber, null);
    for (const queued of this.queue.splice(0)) this.send(queued.channel, queued.events);
  }

  /** Sends a frame and waits for its ack; null on timeout/close. */
  private request(
    ws: WebSocket,
    frame: Record<string, unknown>,
  ): Promise<{ ok?: boolean; reason?: string } | null> {
    const reqId = requestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId);
        resolve(null);
      }, JOIN_ACK_TIMEOUT_MS);
      this.pendingAcks.set(reqId, (ack) => {
        clearTimeout(timer);
        resolve(ack);
      });
      try {
        ws.send(JSON.stringify({ ...frame, reqId }));
      } catch {
        clearTimeout(timer);
        this.pendingAcks.delete(reqId);
        resolve(null);
      }
    });
  }

  private receive(frame: Record<string, unknown>) {
    switch (frame.type) {
      case "room:join:ack":
      case "game:publish:ack": {
        const settle = typeof frame.reqId === "string" ? this.pendingAcks.get(frame.reqId) : undefined;
        if (settle) {
          this.pendingAcks.delete(frame.reqId as string);
          settle(frame as { ok?: boolean; reason?: string });
          if (frame.type === "game:publish:ack" && !frame.ok)
            console.warn("[realtime] game:publish rejected", frame.reason);
        }
        return;
      }
      case "game:message":
        if ("message" in frame) this.deliver("game", frame.message);
        return;
      case "live:warden":
        this.deliver("warden", frame.state);
        return;
      case "presence:ping":
        this.deliver("presence", { from: frame.from, at: frame.at });
        return;
      case "room:reject":
        this.joinFailure = typeof frame.reason === "string" ? frame.reason : "room-full";
        return;
      // presence:timeout / presence:left / room:members need no wiring:
      // EventsNet already infers absence from ping silence (5 s timeout +
      // 10 s grace), the same policy the server sweeps with.
    }
  }

  private send(channel: string, events: unknown[]) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const kind = kindOf(channel);
    for (const event of events) {
      if (kind === "warden") {
        ws.send(JSON.stringify({ type: "live:warden", state: event }));
      } else if (kind === "presence") {
        const at = (event as { at?: number } | null)?.at ?? Date.now();
        ws.send(JSON.stringify({ type: "presence:ping", at }));
      } else {
        const gameChannel = channel.endsWith("/cmd") ? "cmd" : "room";
        ws.send(
          JSON.stringify({ type: "game:publish", channel: gameChannel, message: event, reqId: requestId() }),
        );
      }
    }
  }

  private deliver(kind: ChannelKind, payload: unknown) {
    for (const subscriber of this.subscribers) {
      if (subscriber.kind !== kind) continue;
      try {
        subscriber.onEvent(payload);
      } catch (error) {
        console.error("[realtime] event handler failed", error);
      }
    }
  }

  private settle(subscriber: Subscriber, error: Error | null) {
    if (!subscriber.settle) return;
    if (error) subscriber.settle.reject(error);
    else subscriber.settle.resolve();
    subscriber.settle = null;
  }

  private reconnect() {
    this.joined = false;
    this.ws = null;
    if (this.closed) return;
    const delay = Math.min(MAX_RETRY_MS, 500 * 2 ** this.attempts++) * (0.5 + Math.random() / 2);
    this.retry = setTimeout(() => {
      if (!this.closed) this.open();
    }, delay);
  }
}
