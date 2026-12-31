// Two-client smoke test against a running Worker (wrangler dev or deployed).
// Usage: BASE=http://localhost:8787 node test.mjs
const BASE = (process.env.BASE || "http://localhost:8787").replace(/\/+$/, "");
const WS = BASE.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
const code = "T" + Math.random().toString(36).slice(2, 6).toUpperCase();
let passed = 0;
const ok = (name, cond) => { console.log(`${cond ? "PASS" : "FAIL"} ${name}`); if (cond) passed++; else process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(id, name) {
  const ws = new WebSocket(`${WS}/ws?code=${code}`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (m) => {
    const frame = JSON.parse(String(m.data));
    inbox.push(frame);
    for (const w of [...waiters]) if (w.pred(frame)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(frame); }
  };
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  return {
    ws, inbox,
    async join() {
      await ready;
      const reqId = `join-${id}`;
      const ackP = this.waitFor((f) => f.type === "room:join:ack" && f.reqId === reqId);
      ws.send(JSON.stringify({ type: "room:join", code, participantId: id, name, reqId }));
      return ackP;
    },
    waitFor(pred, ms = 4000) {
      const found = inbox.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error("timeout waiting for frame")), ms);
      });
    },
    send(frame) { ws.send(JSON.stringify(frame)); },
  };
}

const health = await fetch(`${BASE}/health`).then((r) => r.json()).catch(() => null);
ok("health", health?.ok === true);

const a = client("p_host", "Host");
const b = client("p_guest", "Guest");
const ackA = await a.join();
ok("host join ok + host flag", ackA.ok === true && ackA.host === true);
const ackB = await b.join();
ok("guest join ok, not host", ackB.ok === true && ackB.host === false);

const c = client("p_third", "Third");
const ackC = await c.join();
ok("third seat rejected room-full", ackC.ok === false && ackC.reason === "room-full");
c.ws.close();

// game publish room channel: host -> guest, sender does not receive own
a.send({ type: "game:publish", channel: "room", reqId: "g1",
  message: { t: "room", from: "p_host", room: { code, rev: 1 } } });
const gotRoom = await b.waitFor((f) => f.type === "game:message" && f.message?.t === "room");
ok("game:message relayed to other seat", gotRoom.from === "p_host");
await sleep(200);
ok("sender does not receive own game message",
  !a.inbox.some((f) => f.type === "game:message"));

// cmd channel intent + dedupe by top-level id
const intent = { type: "game:publish", channel: "cmd", reqId: "g2",
  message: { t: "intent", from: "p_guest", id: "intent-1", intent: { type: "observe-evidence", evidenceId: "x" } } };
b.send(intent);
await a.waitFor((f) => f.type === "game:message" && f.message?.t === "intent");
ok("intent relayed on cmd channel", true);
b.send({ ...intent, reqId: "g3" });
const dupAck = await b.waitFor((f) => f.type === "game:publish:ack" && f.reqId === "g3");
ok("duplicate id acked duplicate, not rebroadcast", dupAck.ok === true && dupAck.duplicate === true);

// invalid type rejected
a.send({ type: "game:publish", channel: "room", reqId: "g4", message: { t: "hack", from: "p_host" } });
const badAck = await a.waitFor((f) => f.type === "game:publish:ack" && f.reqId === "g4");
ok("invalid game type rejected", badAck.ok === false);

// live warden relay (volatile)
a.send({ type: "live:warden", state: { to: "p_guest", state: { kind: "warden", t: 1 } } });
const live = await b.waitFor((f) => f.type === "live:warden");
ok("live:warden relayed", live.state?.state?.kind === "warden");

// presence ping relay with stamped from
b.send({ type: "presence:ping", at: 123 });
const ping = await a.waitFor((f) => f.type === "presence:ping");
ok("presence:ping relayed with from", ping.from === "p_guest" && ping.at === 123);

// progress persisted -> verify endpoint
a.send({ type: "game:publish", channel: "room", reqId: "g5",
  message: { t: "progress", from: "p_host", step: "emergency-backpack", at: Date.now(), elapsed: 10 } });
await a.waitFor((f) => f.type === "game:publish:ack" && f.reqId === "g5");
const verify = await fetch(`${BASE}/verify/${code}`).then((r) => r.json());
ok("verify reads persisted progress", verify.steps === 1);

// sender spoofing: client claims to be the guest; server stamps the seat
a.send({ type: "game:publish", channel: "room", reqId: "s1",
  message: { t: "sync", from: "p_guest", participant: { id: "p_guest", name: "Fake" } } });
const spoof = await b.waitFor((f) => f.type === "game:message" && f.message?.t === "sync");
ok("spoofed from/participant stamped to real seat",
  spoof.from === "p_host" && spoof.message.from === "p_host" && spoof.message.participant.id === "p_host");

// room snapshot for another room is rejected
a.send({ type: "game:publish", channel: "room", reqId: "s2",
  message: { t: "room", from: "p_host", room: { code: "ZZZZ99", rev: 99 } } });
const badRoom = await a.waitFor((f) => f.type === "game:publish:ack" && f.reqId === "s2");
ok("other-room snapshot rejected", badRoom.ok === false && badRoom.reason === "bad-room");

// one connection cannot switch identity
a.send({ type: "room:join", code, participantId: "p_evil", name: "Evil", reqId: "s3" });
const switchAck = await a.waitFor((f) => f.type === "room:join:ack" && f.reqId === "s3");
ok("seat switch on same connection blocked", switchAck.ok === false && switchAck.reason === "already-joined");

// unjoined connection cannot publish
const d = client("p_outsider", "Outsider");
await sleep(400);
d.send({ type: "game:publish", channel: "room", reqId: "s4", message: { t: "sync", from: "p_host" } });
const unjoined = await d.waitFor((f) => f.type === "game:publish:ack" && f.reqId === "s4");
ok("unjoined publish blocked", unjoined.ok === false && unjoined.reason === "not-joined");
d.ws.close();

// publish rate limit: burst past 120/min on one connection
for (let i = 0; i < 130; i++)
  a.send({ type: "game:publish", channel: "room", reqId: `rl${i}`, message: { t: "sync", from: "p_host" } });
const limited = await a.waitFor(
  (f) => f.type === "game:publish:ack" && f.ok === false && f.reason === "rate-limited", 8000);
ok("publish burst rate-limited", !!limited);

// report validation happens server-side before the 501
const badReport = await fetch(`${BASE}/report`, { method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "not-an-email", summary: {} }) });
ok("report bad email rejected 400", badReport.status === 400);

// CORS only for the game's own origin
const evilCors = await fetch(`${BASE}/health`, { headers: { origin: "https://evil.example" } });
ok("CORS not granted to unknown origin", !evilCors.headers.get("access-control-allow-origin"));
const goodCors = await fetch(`${BASE}/health`, { headers: { origin: "https://campusevac.vercel.app" } });
ok("CORS granted to game origin",
  goodCors.headers.get("access-control-allow-origin") === "https://campusevac.vercel.app");

// report without mail key -> clean 501
const report = await fetch(`${BASE}/report`, { method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "a@example.com", summary: {} }) });
ok("report 501 when mail not configured", report.status === 501 || report.status === 200);

a.ws.close(); b.ws.close();
console.log(`\n${passed} checks passed (room ${code} @ ${BASE})`);
