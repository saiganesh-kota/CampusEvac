// CampusEvac realtime server on Cloudflare Workers + Durable Objects.
// Free tier, no card, deployed from a local folder with `npx wrangler deploy`
// (no GitHub). One Durable Object per room code; DO SQLite holds the event
// log (replacing DynamoDB, 7-day TTL), seats and idempotency keys.
//
// Design rule preserved from the AWS version: TRANSPORT + VALIDATION +
// PERSISTENCE only. Host browser owns the lobby, evacuee browser owns the
// drill; this server never decides game outcomes.
//
// Wire protocol (JSON frames over one native WebSocket per player):
//   client -> {type:"room:join", code, participantId, name, reqId}
//          <- {type:"room:join:ack", reqId, ok, host, members} | {ok:false, reason:"room-full"}
//   client -> {type:"game:publish", channel:"room"|"cmd", message, reqId}
//          <- {type:"game:publish:ack", reqId, ok, duplicate?}   (other seat gets game:message)
//   client -> {type:"live:warden", state}      (volatile 12 Hz, relayed, never stored)
//   client -> {type:"presence:ping", at}       (relayed with server-stamped from)
//   client -> {type:"room:leave"}              (frees the seat immediately)
//   server -> {type:"game:message"|"live:warden"|"presence:ping"|
//                   "presence:timeout"|"presence:left"|"room:members"|"room:reject", ...}
// HTTP: GET /health, GET /verify/{code}, POST /report (optional Resend).

const CODE_RE = /^[A-Z0-9]{4,8}$/;
const GAME_TYPES = new Set(["sync", "room", "reject", "leave", "progress", "intent", "ack"]);
const MAX_MESSAGE_CHARS = 8000; // mirrors the old AppSync handler cap
const MAX_SEATS = 2;

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};
const json = (status, obj) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...cors } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/health") return json(200, { ok: true, service: "campusevac-rt" });

    if (url.pathname === "/report" && request.method === "POST") {
      // Optional report email (replaces SES). Without RESEND_API_KEY it is
      // skipped cleanly; the client shows the full report on screen anyway.
      if (!env.RESEND_API_KEY)
        return json(501, { error: "email-not-configured", hint: "set RESEND_API_KEY or skip mailer" });
      let data;
      try { data = await request.json(); } catch { return json(400, { error: "bad-json" }); }
      if (!data?.email || !data?.summary) return json(400, { error: "email+summary required" });
      if (typeof data.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) || data.email.length > 254)
        return json(400, { error: "bad-email" });
      if (JSON.stringify(data.summary).length > 20000) return json(413, { error: "summary-too-large" });
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: env.REPORT_FROM || "CampusEvac <onboarding@resend.dev>",
          to: [data.email],
          subject: "Your CampusEvac drill report",
          text: typeof data.summary === "string" ? data.summary : JSON.stringify(data.summary, null, 2),
        }),
      }).catch(() => null);
      return r?.ok ? json(200, { ok: true }) : json(502, { error: "resend-failed" });
    }

    const verify = url.pathname.match(/^\/verify\/([A-Za-z0-9]{4,8})$/);
    if (verify && request.method === "GET") {
      const code = verify[1].toUpperCase();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(`https://room/verify?code=${code}`);
    }

    if (url.pathname === "/ws") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!CODE_RE.test(code)) return json(400, { error: "bad-code" });
      if (request.headers.get("Upgrade") !== "websocket")
        return json(426, { error: "websocket-upgrade-required" });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    return json(404, { error: "not-found" });
  },
};

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS members (
      participant_id TEXT PRIMARY KEY, name TEXT, host INTEGER,
      online INTEGER, last_seen INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT, type TEXT,
      msg_id TEXT, at INTEGER, ttl INTEGER, payload TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER)`);
    this.presenceTimeoutMs = Number(env.PRESENCE_TIMEOUT_MS || 5000);
    this.presenceGraceMs = Number(env.PRESENCE_GRACE_MS || 10000);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/verify") return this.verify(url.searchParams.get("code") || "");
    // WebSocket upgrade (hibernation API: idle rooms cost nothing)
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ participantId: null, lastLiveAt: 0, code: (url.searchParams.get("code") || "").toUpperCase() });
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Advisory verify — replaces GET /api/verify/[code] (DynamoDB query).
  verify(code) {
    const rows = [...this.sql.exec(
      "SELECT at FROM events WHERE type='progress' ORDER BY at")];
    const times = rows.map((r) => r.at);
    const spacingOk = times.every((t, i) => i === 0 || t - times[i - 1] >= 2000);
    const totalOk = times.length < 2 || times[times.length - 1] - times[0] >= 30000;
    return json(200, {
      code, steps: times.length, spacingOk, totalOk,
      verified: times.length > 0 && times.length <= 7 && spacingOk && totalOk,
      note: "advisory only, same as AWS version",
    });
  }

  members() {
    return [...this.sql.exec("SELECT * FROM members")].map((m) => ({
      id: m.participant_id, name: m.name, host: !!m.host, online: !!m.online,
    }));
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch { /* socket already gone */ }
  }

  broadcast(exceptParticipantId, obj) {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (att.participantId && att.participantId !== exceptParticipantId) this.send(ws, obj);
    }
  }

  broadcastAll(obj) {
    for (const ws of this.ctx.getWebSockets()) this.send(ws, obj);
  }

  async scheduleSweep() {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async alarm() {
    const now = Date.now();
    // 7-day TTL, like the old DynamoDB table
    this.sql.exec("DELETE FROM events WHERE ttl < ?", Math.floor(now / 1000));
    this.sql.exec("DELETE FROM seen WHERE at < ?", now - 7 * 24 * 3600 * 1000);
    for (const m of [...this.sql.exec("SELECT * FROM members")]) {
      const silent = now - m.last_seen;
      if (m.online && silent > this.presenceTimeoutMs) {
        this.sql.exec("UPDATE members SET online=0 WHERE participant_id=?", m.participant_id);
        this.broadcastAll({ type: "presence:timeout", from: m.participant_id, silentMs: silent });
        this.broadcastAll({ type: "room:members", members: this.members() });
      } else if (!m.online && silent > this.presenceTimeoutMs + this.presenceGraceMs) {
        this.sql.exec("DELETE FROM members WHERE participant_id=?", m.participant_id);
        this.broadcastAll({ type: "presence:left", from: m.participant_id });
        this.broadcastAll({ type: "room:members", members: this.members() });
      }
    }
    const remaining = [...this.sql.exec("SELECT COUNT(*) AS n FROM members")][0].n;
    if (remaining > 0) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  webSocketMessage(ws, raw) {
    let frame;
    try { frame = JSON.parse(String(raw)); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    const ack = (type, obj) => frame.reqId && this.send(ws, { type, reqId: frame.reqId, ...obj });

    switch (frame.type) {
      case "room:join": {
        const code = String(frame.code || "").toUpperCase();
        const participantId = String(frame.participantId || "").slice(0, 64);
        const name = String(frame.name || "").slice(0, 16);
        if (!CODE_RE.test(code) || !participantId || (att.code && code !== att.code))
          return ack("room:join:ack", { ok: false, reason: "bad-join" });
        const existing = [...this.sql.exec(
          "SELECT * FROM members WHERE participant_id=?", participantId)][0];
        const count = [...this.sql.exec("SELECT COUNT(*) AS n FROM members")][0].n;
        if (!existing && count >= MAX_SEATS) {
          this.send(ws, { type: "room:reject", code, reason: "room-full" });
          return ack("room:join:ack", { ok: false, reason: "room-full" });
        }
        const host = existing ? existing.host : count === 0 ? 1 : 0;
        this.sql.exec(
          `INSERT INTO members VALUES (?,?,?,?,?)
           ON CONFLICT(participant_id) DO UPDATE SET name=excluded.name, online=1, last_seen=excluded.last_seen`,
          participantId, name, host, 1, Date.now());
        ws.serializeAttachment({ ...att, participantId });
        void this.scheduleSweep();
        this.broadcastAll({ type: "room:members", code, members: this.members() });
        return ack("room:join:ack", { ok: true, code, host: !!host, members: this.members() });
      }

      case "game:publish": {
        if (!att.participantId) return ack("game:publish:ack", { ok: false, reason: "not-joined" });
        const { channel } = frame;
        const message = frame.message && typeof frame.message === "object"
          ? { ...frame.message, from: att.participantId } : frame.message;
        const err = this.validGameMessage(channel, message);
        if (err) return ack("game:publish:ack", { ok: false, reason: err });
        const id = message.id ?? message.key ?? message.idempotencyKey ?? null;
        if (id != null) {
          const key = `${channel}:${id}`;
          const seen = [...this.sql.exec("SELECT key FROM seen WHERE key=?", key)][0];
          if (seen) return ack("game:publish:ack", { ok: true, duplicate: true });
          this.sql.exec("INSERT INTO seen VALUES (?,?)", key, Date.now());
        }
        const now = Date.now();
        this.sql.exec("INSERT INTO events (channel,type,msg_id,at,ttl,payload) VALUES (?,?,?,?,?,?)",
          channel, message.t, String(id ?? ""), now,
          Math.floor(now / 1000) + 7 * 24 * 3600, JSON.stringify(message));
        this.broadcast(att.participantId,
          { type: "game:message", channel, message, from: att.participantId });
        return ack("game:publish:ack", { ok: true, duplicate: false });
      }

      case "live:warden": {
        if (!att.participantId) return;
        const now = Date.now();
        if (now - (att.lastLiveAt || 0) < 50) return; // >20/s dropped, stale positions are useless
        if (!frame.state || JSON.stringify(frame.state).length > MAX_MESSAGE_CHARS) return;
        ws.serializeAttachment({ ...att, lastLiveAt: now });
        this.broadcast(att.participantId, { type: "live:warden", state: frame.state, from: att.participantId });
        return;
      }

      case "presence:ping": {
        if (!att.participantId) return;
        this.sql.exec("UPDATE members SET online=1, last_seen=? WHERE participant_id=?",
          Date.now(), att.participantId);
        this.broadcast(att.participantId,
          { type: "presence:ping", from: att.participantId, at: frame.at ?? Date.now() });
        return;
      }

      case "room:leave": {
        if (att.participantId) {
          this.sql.exec("DELETE FROM members WHERE participant_id=?", att.participantId);
          ws.serializeAttachment({ ...att, participantId: null });
          this.broadcastAll({ type: "room:members", members: this.members() });
        }
        return;
      }
    }
  }

  webSocketClose(ws) {
    // Seat is kept for the reconnect grace; the alarm sweep releases it
    // after timeout+grace of silence. Explicit room:leave frees it at once.
    const att = ws.deserializeAttachment() || {};
    if (att.participantId) {
      this.sql.exec("UPDATE members SET online=0, last_seen=? WHERE participant_id=?",
        Date.now(), att.participantId);
      void this.scheduleSweep();
    }
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  validGameMessage(channel, message) {
    if (channel !== "room" && channel !== "cmd") return "bad-channel";
    if (!message || typeof message !== "object") return "bad-message";
    if (!GAME_TYPES.has(message.t)) return "bad-type";
    if (channel === "cmd" && message.t !== "intent" && message.t !== "ack") return "bad-cmd-type";
    if (channel === "room" && (message.t === "intent" || message.t === "ack")) return "bad-room-type";
    if (JSON.stringify(message).length > MAX_MESSAGE_CHARS) return "too-large";
    return null;
  }
}
