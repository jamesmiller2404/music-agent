# Deploying Music Agent Web App to Cloudflare (\$0/mo — No Custom Domain Needed)

This guide gets your private 5-user web app running locally first, then deployed to your free `*.workers.dev` URL behind **Cloudflare Access** (email-code login for 5 emails) and connected privately to your Windows PC via **Cloudflare Tunnel + Workers VPC**.

---

## Part 1 — Test Locally on Your Windows PC First

### 1. Generate a shared secret & configure `.env`
Pick any long random string (e.g., `ma_secret_9f8a7b6c5d4e3f2a1b0c`) and add it to your root `.env` file alongside `GEMINI_API_KEY` and `FFMPEG_LOCATION`:

```env
GEMINI_API_KEY=your_existing_gemini_key
FFMPEG_LOCATION=C:\ffmpeg-2025-02-17-git-b92577405b-essentials_build\bin
RUNNER_SECRET=your_long_random_secret_here
```

### 2. Install & start the local Windows runner (with Task Manager + System Tray indicator)
```bash
cd runner
pip install -r requirements.txt
python server.py
```
You should see:
- `✅ FFmpeg detected at: C:\ffmpeg-...`
- `🟢 Windows System Tray + Task Manager activity indicator started.`
- A **green icon** in your Windows System Tray (bottom-right next to the clock) and **`Music Agent Runner [IDLE]`** under **Apps** in Windows Task Manager (`Ctrl+Shift+Esc`).

### 3. Configure & run the Cloudflare Worker + React GUI locally
Open a second terminal:
```bash
cd webapp
npm install
cp .dev.vars.example .dev.vars
```
Edit `webapp/.dev.vars` so `GEMINI_API_KEY` and `RUNNER_SECRET` match your root `.env`.

Apply the local D1 database migration and start the dev server:
```bash
npm run db:migrate:local
npm run dev
```
Open **http://localhost:5173** in your browser! Verify:
1. Top-right pill shows **🟢 Server Online**.
2. Browse **Artist Discography** → `"John Williams"` → filter `"close encounters"` → pick edition → confirm tracklist → review YouTube matches → download MP3/ZIP.
3. Watch your Windows **Task Manager** title and **System Tray** icon turn **amber/active** while downloading, then return to **green/idle**!

---

## Part 2 — Deploy Online to Cloudflare (\$0/month, No Custom Domain)

### 1. Sign in to Cloudflare Wrangler
```bash
cd webapp
npx wrangler login
```

### 2. Create the free D1 database & apply migrations
```bash
npx wrangler d1 create music-agent-db
```
Copy the printed `database_id` into `webapp/wrangler.jsonc` (replacing `REPLACE_WITH_D1_DATABASE_ID`), then run:
```bash
npm run db:migrate:remote
```

### 3. Upload your Worker Secrets (never committed to Git)
```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put RUNNER_SECRET
npx wrangler secret put APP_PASSWORD
```
*(Use the same `GEMINI_API_KEY` and `RUNNER_SECRET` from your `.env`, and set `APP_PASSWORD` to the shared invite passcode you'll text your sister and friends!)*

### 4. Connect your Windows PC privately via Cloudflare Tunnel + Workers VPC (Free, No Domain!)
1. Install `cloudflared` on Windows:
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. In the [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/):
   - Go to **Networks → Tunnels → Create a tunnel → Cloudflared**.
   - Name it `music-agent-pc` and copy the **Tunnel Token** and **Tunnel ID**.
3. Create a private **Workers VPC Service** pointing through that tunnel to your local FastAPI runner (`127.0.0.1:8787`):
   ```bash
   npx wrangler vpc service create music-agent-runner --type http --tunnel-id <YOUR_TUNNEL_ID> --ipv4 127.0.0.1 --http-port 8787
   ```
   Copy the returned **VPC Service ID**, uncomment the `vpc_services` block in `webapp/wrangler.jsonc`, and paste your `service_id`.
4. Add your Tunnel Token into `runner/start-runner.bat` (uncomment the `cloudflared tunnel run --token ...` line) so double-clicking `runner/start-runner.bat` starts **both** the runner (with Task Manager/Tray indicator) and the Cloudflare Tunnel together!

### 5. Build & Deploy to `*.workers.dev`
```bash
cd webapp
npm run cf-typegen
npm run deploy
```
Wrangler prints your live URL:
`https://music-agent.<your-subdomain>.workers.dev`

---

## Part 3 — Share With Your 5 Friends (Simple Name + Invite Passcode)

No Cloudflare Zero Trust email-code setup is needed! Your Worker automatically enforces `APP_PASSWORD` on every API endpoint:

1. Text your sister and friends two things:
   - Your URL: `https://music-agent.<your-subdomain>.workers.dev`
   - Your shared invite passcode (`APP_PASSWORD`)
2. When they open the URL, they enter **their name** (e.g. `Sarah`) and the **invite passcode** once — they stay signed in on their browser for **30 days** via a signed `HttpOnly` cookie.
3. Their download history is tracked separately under their name in D1, and your **Windows Task Manager** + **System Tray** + **Live Host Monitor** show their name, IP, city, and search terms in real time (including any failed login attempts!).
4. To revoke access for everyone instantly at any time, simply update `APP_PASSWORD` in Cloudflare Secrets (`npx wrangler secret put APP_PASSWORD` or in the Cloudflare Dashboard).
