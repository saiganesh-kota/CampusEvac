# CampusEvac — card-free deploy (Vercel + Cloudflare, no credit card)

Live: frontend on Vercel Hobby, realtime Worker at https://campusevac-rt.saiganesh-kota.workers.dev (source in `realtime-cloudflare/`). Original AWS/AppSync version is legacy; see README.

| Piece | Where | How |
|---|---|---|
| Realtime server (rooms, relay, verify) | Cloudflare Workers + Durable Objects, free `*.workers.dev` | `npx wrangler deploy` in `../campusevac-cloudflare/` |
| Frontend (this folder) | Vercel Hobby | `npx vercel --prod` in this folder |

Order matters: **Worker first**, copy its URL, set it as a Vercel env var,
**then** deploy the frontend (`NEXT_PUBLIC_*` is inlined at build time).

## 1. Realtime server — Cloudflare (free, no card)

Prereq: a free Cloudflare account (email + password; no card for Workers free).

```powershell
cd campusevac-cloudflare
npm install
npx wrangler login        # opens browser, approve
npx wrangler deploy
```

Output ends with a URL like `https://campusevac-rt.<your-subdomain>.workers.dev`.
Check it: open `<that-url>/health` — should show `{"ok":true,...}`.

Optional report email (skip if unsure — debrief shows the full report anyway):

```powershell
npx wrangler secret put RESEND_API_KEY
```

Resend's free test sender only mails the account owner; arbitrary recipients
need a verified domain. Without the secret, `/report` answers 501 and the
client says email is not configured.

## 2. Frontend — Vercel CLI from this folder (no Git)

Prereq: free Vercel account. From this folder (`campusevac-client`):

```powershell
npm install
npx vercel login          # opens browser / email link
npx vercel link           # create/link a project (accept defaults; framework = Next.js)
npx vercel env add NEXT_PUBLIC_REALTIME_URL production
#   paste the Worker URL from step 1, e.g. https://campusevac-rt.<sub>.workers.dev
npx vercel --prod
```

`vercel --prod` uploads this local folder and builds on Vercel. The env var
must exist **before** that build, because `NEXT_PUBLIC_REALTIME_URL` is baked
into the client bundle (and into the CSP `connect-src` in `next.config.ts`).
If you change the Worker URL later: update the env var and redeploy.

Solo practice (`/simulation/play`) works even with no realtime URL set;
two-player rooms need it.

## 3. Verify after deploy

1. Open the Vercel URL, play solo once (briefing voice = pre-rendered clips;
   situational lines use your browser's speech voice).
2. Create a room on laptop, join from phone with the code/link: lobby should
   flip to 2/2, countdown, random roles, briefing, warden commands
   (Observe → Verify → Send route), debrief.
3. Refresh mid-lobby and close the partner tab once: seat reclaim / presence
   grace (5 s timeout + 10 s grace) should behave like the AWS version.

## Honest unverified items

- Verified locally (2026-12-31): Worker under `wrangler dev` passed a
  13-check two-client test (join/host, room-full, game relay, dedupe,
  invalid-type reject, live relay, presence, verify persistence, report 501);
  client typecheck + lint clean (2 unused-arg warnings), production build
  passes with and without `NEXT_PUBLIC_REALTIME_URL`, pages `/`,
  `/simulation/play`, `/simulation/rooms` return 200 against the local Worker.
- **Not yet verified:** a real two-device (phone + laptop) full drill against
  the deployed Worker + Vercel URL, refresh-rejoin mid-drill, partner-tab-close
  during active phase, speechSynthesis voice quality on iPhone Safari.
- Report email is off unless `RESEND_API_KEY` is set (see above); the
  verification badge needs recorded progress, which the Durable Object now
  persists in its SQLite (7-day TTL).
- Free-tier limits: Workers free = 100k requests/day; Durable Objects free
  tier covers this scale. No card is required for either Vercel Hobby or
  Cloudflare Workers free.
- The old AWS code paths are stubbed (`app/api/*` answer 501) and `infra/`
  is kept only for the interview story — do not deploy it.
- Socket.io fallback adapter: `app/simulation/net/events.socketio.fallback.ts.txt`
  (for the Render/VM server in `../campusevac-server/`), not used by default.
