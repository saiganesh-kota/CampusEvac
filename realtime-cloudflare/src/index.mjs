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
const PARTICIPANT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GAME_TYPES = new Set(["sync", "room", "reject", "leave", "progress", "intent", "ack"]);
const MAX_MESSAGE_CHARS = 8000; // mirrors the old AppSync handler cap
const MAX_FRAME_CHARS = 16384; // whole WebSocket frame, checked before parsing
const MAX_SEATS = 2;

// Rate limits. Live position sync (live:warden, 12 Hz) keeps its own
// 50 ms throttle below; these windows only cover join/publish/ping and
// the HTTP endpoints, so normal play is nowhere near them.
const LIMITS = {
  join: { max: 10, windowMs: 60_000 }, // per connection
  publish: { max: 120, windowMs: 60_000 }, // per connection, game:publish
  ping: { max: 30, windowMs: 60_000 }, // per connection (legit: 1 per 2 s)
  wsUpgrade: { max: 30, windowMs: 60_000 }, // per IP
  report: { max: 5, windowMs: 60_000 }, // per IP
  verify: { max: 60, windowMs: 60_000 }, // per IP
};

// Per-IP HTTP limiter. In-memory per Worker isolate: it stops bursts from
// one address; it is not a global quota (that needs a shared store).
const ipHits = new Map();
function ipLimited(request, kind) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const { max, windowMs } = LIMITS[kind];
  const now = Date.now();
  const key = `${kind}:${ip}`;
  let hit = ipHits.get(key);
  if (!hit || now - hit.start >= windowMs) {
    hit = { start: now, count: 0 };
    ipHits.set(key, hit);
    if (ipHits.size > 5000) // opportunistic cleanup of expired windows
      for (const [k, v] of ipHits) if (now - v.start >= windowMs) ipHits.delete(k);
  }
  hit.count += 1;
  return hit.count > max;
}

// Only the game's own origins may read HTTP responses in a browser.
// (WebSocket play is not CORS-bound; the room code is the capability.)
const ALLOWED_ORIGINS = new Set(["https://campusevac.vercel.app"]);
function corsHeaders(request) {
  const origin = request.headers.get("origin") || "";
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (!ALLOWED_ORIGINS.has(origin) && !local) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    vary: "origin",
  };
}
const json = (status, obj, request) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...(request ? corsHeaders(request) : {}) },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    if (url.pathname === "/health") return json(200, { ok: true, service: "campusevac-rt" }, request);

    if (url.pathname === "/report" && request.method === "POST") {
      if (ipLimited(request, "report"))
        return json(429, { error: "rate-limited" }, request);
      // Validate on the server first; only then answer honestly about
      // whether email is configured. The mail key, when set, lives in a
      // Worker secret — never in the frontend.
      const body = await request.text().catch(() => "");
      if (body.length > 32768) return json(413, { error: "body-too-large" }, request);
      let data;
      try { data = JSON.parse(body); } catch { return json(400, { error: "bad-json" }, request); }
      if (!data || typeof data !== "object" || !data.email || !data.summary)
        return json(400, { error: "email+summary required" }, request);
      if (typeof data.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) || data.email.length > 254)
        return json(400, { error: "bad-email" }, request);
      if (typeof data.summary !== "string" && typeof data.summary !== "object")
        return json(400, { error: "bad-summary" }, request);
      if (JSON.stringify(data.summary).length > 20000)
        return json(413, { error: "summary-too-large" }, request);
      // Optional report email (replaces SES). Without RESEND_API_KEY it is
      // skipped cleanly; the client shows the full report on screen anyway.
      if (!env.RESEND_API_KEY)
        return json(501, { error: "email-not-configured", hint: "set RESEND_API_KEY or skip mailer" }, request);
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
      return r?.ok ? json(200, { ok: true }, request) : json(502, { error: "resend-failed" }, request);
    }

    const verify = url.pathname.match(/^\/verify\/([A-Za-z0-9]{4,8})$/);
    if (verify && request.method === "GET") {
      if (ipLimited(request, "verify"))
        return json(429, { error: "rate-limited" }, request);
      const code = verify[1].toUpperCase();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      const res = await stub.fetch(`https://room/verify?code=${code}`);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(request))) headers.set(k, v);
      return new Response(res.body, { status: res.status, headers });
    }

    if (url.pathname === "/ws") {
      if (ipLimited(request, "wsUpgrade"))
        return json(429, { error: "rate-limited" }, request);
      const code = (url.searchParams.get("code") || "").toUpperCase();
      if (!CODE_RE.test(code)) return json(400, { error: "bad-code" }, request);
      if (request.headers.get("Upgrade") !== "websocket")
        return json(426, { error: "websocket-upgrade-required" }, request);
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    return json(404, { error: "not-found" }, request);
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

  // Per-connection fixed-window limiter; counters ride in the socket
  // attachment so they survive hibernation with the connection.
  connLimited(ws, att, kind) {
    const { max, windowMs } = LIMITS[kind];
    const now = Date.now();
    att.rates = att.rates || {};
    let hit = att.rates[kind];
    if (!hit || now - hit.start >= windowMs) hit = att.rates[kind] = { start: now, count: 0 };
    hit.count += 1;
    ws.serializeAttachment(att);
    return hit.count > max;
  }

  webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_FRAME_CHARS) return;
    let frame;
    try { frame = JSON.parse(raw); } catch { return; }
    if (!frame || typeof frame !== "object" || typeof frame.type !== "string") return;
    const att = ws.deserializeAttachment() || {};
    const reqId = typeof frame.reqId === "string" && frame.reqId.length <= 64 ? frame.reqId : null;
    const ack = (type, obj) => reqId && this.send(ws, { type, reqId, ...obj });

    switch (frame.type) {
      case "room:join": {
        if (this.connLimited(ws, att, "join"))
          return ack("room:join:ack", { ok: false, reason: "rate-limited" });
        const code = String(frame.code || "").toUpperCase();
        const participantId = String(frame.participantId || "");
        const name = String(frame.name || "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 16);
        // Join code must match the room this socket connected to, and one
        // connection holds one seat: it cannot switch identity mid-room.
        if (!CODE_RE.test(code) || !PARTICIPANT_RE.test(participantId) || (att.code && code !== att.code))
          return ack("room:join:ack", { ok: false, reason: "bad-join" });
        if (att.participantId && att.participantId !== participantId)
          return ack("room:join:ack", { ok: false, reason: "already-joined" });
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
        // Only a joined seat may publish; the sender is stamped from the
        // seat this connection claimed, never trusted from the client.
        if (!att.participantId) return ack("game:publish:ack", { ok: false, reason: "not-joined" });
        if (this.connLimited(ws, att, "publish"))
          return ack("game:publish:ack", { ok: false, reason: "rate-limited" });
        const { channel } = frame;
        const message = frame.message && typeof frame.message === "object" && !Array.isArray(frame.message)
          ? { ...frame.message, from: att.participantId } : frame.message;
        if (message && typeof message === "object") {
          // Nested identities are stamped too, and a room snapshot must
          // belong to this room — no publishing into another room's state.
          if (message.participant && typeof message.participant === "object")
            message.participant = { ...message.participant, id: att.participantId };
          if (message.room && typeof message.room === "object" && att.code &&
              String(message.room.code || "").toUpperCase() !== att.code)
            return ack("game:publish:ack", { ok: false, reason: "bad-room" });
        }
        const err = this.validGameMessage(channel, message);
        if (err) return ack("game:publish:ack", { ok: false, reason: err });
        const rawId = message.id ?? message.key ?? message.idempotencyKey ?? null;
        if (rawId != null && (typeof rawId !== "string" && typeof rawId !== "number" || String(rawId).length > 128))
          return ack("game:publish:ack", { ok: false, reason: "bad-id" });
        const id = rawId;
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
        if (!frame.state || typeof frame.state !== "object" ||
            JSON.stringify(frame.state).length > MAX_MESSAGE_CHARS) return;
        ws.serializeAttachment({ ...att, lastLiveAt: now });
        this.broadcast(att.participantId, { type: "live:warden", state: frame.state, from: att.participantId });
        return;
      }

      case "presence:ping": {
        if (!att.participantId) return;
        if (this.connLimited(ws, att, "ping")) return;
        this.sql.exec("UPDATE members SET online=1, last_seen=? WHERE participant_id=?",
          Date.now(), att.participantId);
        const at = typeof frame.at === "number" && Number.isFinite(frame.at) ? frame.at : Date.now();
        this.broadcast(att.participantId,
          { type: "presence:ping", from: att.participantId, at });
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
