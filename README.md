# Wach — Vercel serverless edition

Flat files (no folders) for phone upload to GitHub. `server.js` exports the
HTTP server/handler for Vercel (see `vercel.json`: all routes rewrite to the
`server.js` function, `index.html` + `wach-logo.png` bundled via
`includeFiles`) and only listens on a port when run directly
(`node server.js`). Set `DATABASE_URL` (Neon Postgres, permanent data) and
`GOOGLE_CLIENT_ID` in Vercel → Project → Settings → Environment Variables.
Deploy steps in Darija: see `DARIJA-STEPS.md` (not needed inside the repo).

---
# Wach — Standalone Server

The complete original Wach as an independent internet app: same red/orange design
(#FF2A00 / #FF7A00 / #FFC400), Google-first + email signup, unique usernames,
Screen 05 chat home, real messaging, groups, 24h status, call history/screen,
voice messages, and WACH AI translation.

**Permanent data:** set `DATABASE_URL` to an external Postgres (free Neon)
and every account/message lives there forever. Without it, the server falls
back to a local SQLite file `wach.db` (local dev / persistent disk only).

## Run locally
```bash
node server.js            # http://localhost:8787
PORT=3000 node server.js  # custom port
```
Requires Node >= 22.5 (uses the built-in `node:sqlite`). Data lives in `wach.db`
next to `server.js` (override with `DATA_DIR=/path`).

## First account = owner
The **first registered account** becomes the app owner/admin. In the app:
**Profile → Developer settings** → paste the Google OAuth **Client ID**
(never the client secret) → Save. Then “Continue with Google” activates.
In Google Cloud, add the site's exact origin (shown in Developer settings)
under **Authorized JavaScript origins** and leave **redirect URIs empty**.
You can also set it via env: `GOOGLE_CLIENT_ID=...apps.googleusercontent.com`.

## Optional full AI
Translation is live out of the box (MyMemory free API). Writing/explain/summarize
run in an honest basic-rules mode until you add an AI key:
```bash
AI_API_KEY=sk-... AI_MODEL=gpt-4o-mini node server.js
# any OpenAI-compatible endpoint: AI_BASE_URL=https://.../v1
```

## Publish permanently — free, data never wiped (Neon + Render)

The APK loads this server's public URL, so it needs a stable HTTPS address
**and** a database that survives restarts. Free Render alone wipes its disk,
so pair it with a free permanent Postgres from Neon:

### 1. Neon — free permanent Postgres
1. Go to **neon.tech** → sign up with Google (free, no card).
2. Create a project named **wach** (region close to Frankfurt, e.g. EU).
3. On the project dashboard, copy the **connection string** — it looks like
   `postgresql://user:password@ep-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=require`.
   Keep it secret: it is the database password. Never commit it to GitHub.

### 2. GitHub — put the code where Render can read it
1. Create a GitHub repo named **wach**.
2. Upload the **contents of this folder** (not the zip, not the folder
   itself), so `render.yaml`, `server.js`, `package.json` and `public/`
   sit at the repo root. Never upload `wach.db` or `cloudflared`
   (both are in `.gitignore`).

### 3. Render — free Web Service
1. render.com → **New → Blueprint** → connect the `wach` repo. The included
   `render.yaml` sets everything: free plan, Frankfurt, Node 22,
   build `npm install --omit=dev`, start `node server.js`,
   health check `/api/config`.
2. When Render asks for environment variables:
   - `DATABASE_URL` → paste the Neon connection string from step 1.
   - `GOOGLE_CLIENT_ID` → paste the OAuth **Client ID** (never the secret).
3. Deploy → you get `https://wach-xxxx.onrender.com`. Tables are created
   automatically on first boot; the first account registered is the owner.
4. Add that exact origin to Google Cloud **Authorized JavaScript origins**
   (leave redirect URIs empty).
5. Point the APK WebView at that URL and rebuild.

> 💤 **Free Render sleeps** after ~15 minutes without visitors, so the first
> open after a quiet period can take ~30–60 seconds to wake. That is the
> only free-tier catch: **accounts and messages are NOT wiped**, because
> they live in Neon, not on Render's disk. Upgrading Render later removes
> the sleep; the database and URL stay the same.

### Railway / Fly.io / any VPS
Same idea: run `node server.js` with `PORT` from the platform and
`DATABASE_URL` pointing at Neon (or any Postgres), serve over HTTPS
(platforms do this automatically; on a VPS put Caddy/Nginx in front).

## Honest limitations
- Live voice/video calling is **not** connected yet: the call screen logs the
  call to history and says so. Next stage = WebRTC + signaling on this server.
- Messages refresh by polling (3.5s in chat, 5s on home), not push/WebSockets yet.
- Voice transcripts use the device/browser speech recognition when available;
  the original audio is always sent and preserved.
- MyMemory free translation has a daily quota; add an AI/translation key for scale.
- No end-to-end encryption yet — do not claim it until implemented.
