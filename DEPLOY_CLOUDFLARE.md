# Deploying Music Agent Web App to Cloudflare

This guide configures the web app locally, then deploys it to Cloudflare Workers and connects it privately to the Windows runner through Workers VPC.

## Part 1 — Local setup

### 1. Configure the Windows runner

Add a strong random `RUNNER_SECRET` to the repository-root `.env`, alongside your existing `GEMINI_API_KEY` and `FFMPEG_LOCATION`:

```env
GEMINI_API_KEY=your_existing_gemini_key
FFMPEG_LOCATION=C:\\ffmpeg\\bin
RUNNER_SECRET=your_long_random_secret_here
```

The runner now refuses to start without `RUNNER_SECRET`. Keep this value private.

### 2. Install and start the runner

```bash
cd runner
pip install -r requirements.txt
python server.py
```

### 3. Configure the Worker locally

```bash
cd webapp
npm install
cp .dev.vars.example .dev.vars
```

Edit `webapp/.dev.vars` and remove any leftover `APP_PASSWORD` line from an earlier version:

- `GEMINI_API_KEY`: your Gemini API key.
- `RUNNER_SECRET`: exactly the same value as the root `.env`.
- `SESSION_SECRET`: a separate, randomly generated secret with at least 32 characters. Do not reuse `RUNNER_SECRET`.
- `INITIAL_ADMIN_SETUP_TOKEN`: another separate, one-time setup token.

Generate two different values in PowerShell or a terminal with `python -c "import secrets; print(secrets.token_urlsafe(48))"`; use one for each setting.
- `LOCAL_RUNNER_URL`: leave as `http://127.0.0.1:8787` for local development.

Apply the local D1 migrations and start the app:

```bash
npm run db:migrate:local
npm run dev
```

**Data note:** migration `0002_user_accounts.sql` drops and recreates the existing `download_history` and `download_jobs` tables. Existing records in those two tables will be lost. This is intentional for the account-identity change; the current data was confirmed to be disposable.

Open `http://localhost:5173`. The first-run screen asks for the setup token, username, display name, and password. Create the first administrator account. Passwords must be at least 12 characters. The Worker uses native PBKDF2-SHA256 with 100,000 iterations to stay within Cloudflare Workers' WebCrypto limit and free-plan constraints. This is a deliberate compatibility compromise below OWASP's current recommended work factor.

After the administrator is created, remove `INITIAL_ADMIN_SETUP_TOKEN` from `.dev.vars` and restart the local Worker. The bootstrap endpoint will also refuse to create another first administrator once any account exists.

## Part 2 — Deploy to Cloudflare

### 1. Sign in

```bash
cd webapp
npx wrangler login
```

### 2. Apply the D1 migration

The D1 database is configured in `webapp/wrangler.jsonc`. Apply migrations only after confirming that the target database is the intended one:

```bash
npm run db:migrate:remote
```

**Warning:** migration 0002 drops and recreates `download_history` and `download_jobs` on the remote database as well. Do not run it against a database whose history or job records must be retained.

### 3. Configure Worker secrets

Set the secrets individually. The old shared-passcode secret is no longer used; remove it if it exists:

```bash
npx wrangler secret delete APP_PASSWORD
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put RUNNER_SECRET
npx wrangler secret put SESSION_SECRET
npx wrangler secret put INITIAL_ADMIN_SETUP_TOKEN
```

Use a unique random value for `SESSION_SECRET` and another unique random value for `INITIAL_ADMIN_SETUP_TOKEN`. Never reuse either value as the runner secret.

### 4. Connect the Windows runner privately

Use your existing Cloudflare Tunnel and Workers VPC service configuration. The runner must have the same `RUNNER_SECRET` as the Worker. Start it with `runner/start-runner.bat` so the tunnel and FastAPI process are both available.

### 5. Build and deploy

```bash
npm run cf-typegen
npm run deploy
```

After deployment, open the Worker URL and complete the first-administrator setup using the configured `INITIAL_ADMIN_SETUP_TOKEN`.

Once the first administrator account has been created, delete the bootstrap secret:

```bash
npx wrangler secret delete INITIAL_ADMIN_SETUP_TOKEN
```

The bootstrap endpoint is permanently disabled by the presence of an account, even if the secret is accidentally left configured. Deleting it is still recommended.

## Part 3 — Create individual accounts

Sign in as the administrator and open **Accounts** in the app header.

- Create one account per person.
- Assign each account a username, display name, password, and role.
- Share each person's credentials privately.
- Reset passwords or disable accounts from the same panel.
- There is no public registration.
- History and download-job ownership are tied to the immutable account ID, not the display name or username.

Disabling an account or resetting its password invalidates its existing sessions. The last active administrator cannot be disabled or demoted.
