# CampusEvac realtime server — Cloudflare Workers + Durable Objects

Free, no card: deploy from this folder.

```powershell
npm install
npx wrangler login
npx wrangler deploy   # prints https://campusevac-rt.<subdomain>.workers.dev
```

Then set that URL as `NEXT_PUBLIC_REALTIME_URL` in Vercel **before** building
the frontend — full steps in `../campusevac-client/DEPLOY.md`.

One Durable Object per room code (`RoomDO`, SQLite storage): seat cap 2 with
reconnect grace, game publish/message with shape validation + idempotency
dedupe, volatile 12 Hz live relay, presence ping/timeout/grace sweep via
alarms, progress event log (7-day TTL) behind `GET /verify/{code}`, optional
Resend report email (`npx wrangler secret put RESEND_API_KEY`, else
`POST /report` = 501), `GET /health`.

Local test:

```powershell
npx wrangler dev --port 8787 --local   # terminal 1
npm test                              # terminal 2 (BASE env to target a deploy)
```
