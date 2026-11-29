# CLIPFORGE — M04.2 STAGING INFRASTRUCTURE CONFIGURATION REPORT

**Document Path:** `docs/M04_2_STAGING_INFRASTRUCTURE_SETUP.md`  
**Milestone:** M04.2 Staging Infrastructure Configuration  
**Date:** November 23, 2026  
**Target Staging Project:** `clipforge-staging`  
**Staging Project Ref:** `ultzosgvyykxsxndblwk`  
**Staging Supabase URL:** `https://ultzosgvyykxsxndblwk.supabase.co`  
**Untouched Primary/Production Project:** `hknzwvvjiwblzkcdkruh`  
**Local Test Suite:** 69/69 passed across 9 suites (Exit Code 0)  
**TypeScript Verification:** `tsc --noEmit` clean (Exit Code 0)  
**Production & Staging Builds:** Clean builds in 10.13s & 10.42s (Exit Code 0)  

---

## 1. Executive Summary & Safety Compliance

Per your strict instructions:
* **The original Supabase project (`hknzwvvjiwblzkcdkruh`) has NOT been contacted or altered.** Its configuration, schema, tables, and storage remain 100% untouched.
* **No remote migrations have been executed.**
* **No Edge Functions or workers have been deployed.**
* **Zero secret values or service role keys have been printed, exposed, or committed.**
* **The local workspace has been fully wired for clean multi-environment isolation** between development, staging (`ultzosgvyykxsxndblwk`), and production.

---

## 2. Files Changed

1. **`.env.staging.example` (Created):**
   - Clean environment configuration template tailored specifically for `clipforge-staging` (`ultzosgvyykxsxndblwk`). Contains exact variable names, placeholder secrets, and runtime parameters.
2. **`.gitignore` (Updated):**
   - Hardened with `.env.*` exclusion pattern (except `.env.example` and `.env.*.example`) to prevent accidental commits of staging secrets or `.env.staging` files.
3. **`.env.example` (Updated):**
   - Added documentation for `VITE_RENDERED_STORAGE_BUCKET=rendered-clips` and explicit server `SUPABASE_URL` under server secrets.
4. **`server/renderWorker.js` (Updated):**
   - Enhanced configuration loader to support multi-environment resolution: priority order `process.env.ENV_FILE` -> `.env.${NODE_ENV}` -> `.env`.
   - Allows running the render daemon in staging mode (`ENV_FILE=.env.staging node server/renderWorker.js --poll` or `NODE_ENV=staging`) without modifying `.env`.
5. **`server/aiWorker.js` (Updated):**
   - Added the same multi-environment candidate resolution priority for the AI moment detection worker daemon.
6. **`package.json` (Updated):**
   - Added `"dev:staging": "vite --mode staging"` and `"build:staging": "tsc && vite build --mode staging"`.
7. **`docs/STAGING_RUNBOOK.md` (Updated):**
   - Documented the data-preserving rollback strategy and updated environment topology with the staging reference `ultzosgvyykxsxndblwk`.

---

## 3. Environment Separation Strategy

```mermaid
flowchart TD
    subgraph Environments
        Dev[Local Development<br/>.env]
        Staging[Staging Environment<br/>.env.staging]
        Prod[Production Environment<br/>Remote Hosting]
    end

    subgraph Targets
        Dev -->|Vite / Local| OrigDB[Preserved Project<br/>hknzwvvjiwblzkcdkruh]
        Staging -->|Vite --mode staging<br/>Worker NODE_ENV=staging| StageDB[Staging Project<br/>ultzosgvyykxsxndblwk]
        Prod -->|Vercel / Cloudflare| ProdDB[Production Project<br/>hknzwvvjiwblzkcdkruh]
    end
```

### Configuration Rules
1. **Frontend Isolation (Vite):**
   - Default `npm run dev` and `npm run build` read from `.env` (preserving existing setup).
   - `npm run dev:staging` and `npm run build:staging` read from `.env.staging` via Vite's native `--mode staging`.
   - Client bundles strictly expose `VITE_` and `NEXT_PUBLIC_` prefixed public variables.
2. **Worker Isolation (Node.js):**
   - Workers default to `.env` if no environment is set.
   - Workers automatically load `.env.staging` when run with `NODE_ENV=staging` or `ENV_FILE=.env.staging`.
   - In cloud container hosting (Railway/Render), environment variables injected directly into the container take absolute precedence over local files.
3. **Secret Boundary:**
   - `SUPABASE_SERVICE_ROLE_KEY` is **never** prefixed with `VITE_` and is never imported into frontend modules.
   - `GEMINI_API_KEY` is restricted exclusively to server-side workers and Supabase Edge Functions.

---

## 4. Migration Preflight Audit (Sequential Plan for `clipforge-staging`)

The new project `ultzosgvyykxsxndblwk` is an empty database. All 4 migrations must be applied sequentially.

| Step | Migration File | Target Objects | Preflight Verification & Safety |
| :--- | :--- | :--- | :--- |
| **01** | `20261122000000_initial_schema.sql` | `uuid-ossp`, `pgcrypto`, `profiles`, `projects`, `clips`, `worker_jobs`, `raw-videos` bucket, base RLS | Installs extensions, creates core schema, sets up `handle_new_user` trigger, initializes `raw-videos` private bucket. |
| **02** | `20261122000001_fix_cross_user_project_ownership.sql` | RLS policies on `clips` and `worker_jobs` | Drops initial loose insert/update policies and enforces cross-user IDOR project ownership validation (`projects.user_id = auth.uid()`). |
| **03** | `20261122000002_add_m03_ai_columns.sql` | `numeric(10,3)` timestamps, AI columns, lease fencing RPCs (`claim_next_worker_job`, `heartbeat_worker_job`, `recover_stale_worker_jobs`, `commit_worker_job_results`) | Widens timestamps for millisecond precision; creates atomic queue routines with `SET search_path = ''`; revokes from public; grants to `service_role`. |
| **04** | `20261122000003_add_m04_rendering.sql` | `rendered-clips` bucket (500 MB limit), render queue RPCs (`claim_next_render_job`, `update_worker_job_progress`, `commit_render_job_results`) | Creates private rendered clips bucket; isolates render queue claiming from AI analysis; grants execute strictly to `service_role`. |

---

## 5. Required Staging Secrets & Placeholders

To activate staging, configure these values in your local `.env.staging` (and staging cloud hosting secrets):

| Variable Name | Exposure Scope | Value / Placeholder Format | Purpose |
| :--- | :--- | :--- | :--- |
| `VITE_SUPABASE_URL` | Client (Public) | `https://ultzosgvyykxsxndblwk.supabase.co` | Staging API gateway |
| `VITE_SUPABASE_ANON_KEY` | Client (Public) | `sb_publishable_...` (from dashboard) | Staging client auth & RLS |
| `NEXT_PUBLIC_SUPABASE_URL` | Client (Public) | `https://ultzosgvyykxsxndblwk.supabase.co` | Compatibility alias |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Client (Public) | `sb_publishable_...` (from dashboard) | Compatibility alias |
| `VITE_SUPABASE_STORAGE_BUCKET` | Client (Public) | `raw-videos` | Upload bucket |
| `VITE_RENDERED_STORAGE_BUCKET` | Client (Public) | `rendered-clips` | Rendered MP4 bucket |
| `SUPABASE_URL` | Server (Private) | `https://ultzosgvyykxsxndblwk.supabase.co` | Backend worker URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server (Private) | `eyJ...` (from Project Settings -> API) | High-privilege worker queue execution |
| `GEMINI_API_KEY` | Server (Private) | `AIzaSy...` (from Google AI Studio) | AI analysis & transcription |
| `GEMINI_MODEL` | Server (Private) | `gemini-2.5-flash` | Gemini model selection |
| `NODE_ENV` | Server (Private) | `staging` | Environment flag |

> [!CAUTION]
> Never copy the `SUPABASE_SERVICE_ROLE_KEY` from the production project into the staging environment. Use the dedicated service role key generated for `ultzosgvyykxsxndblwk`.

---

## 6. Staging Deployment Commands (Ready for Execution Upon Approval)

These commands are prepared and verified. **Do not run them until explicit approval is granted:**

### 1. Link Supabase CLI to Staging Project
```bash
# Login to Supabase CLI if not logged in
npx supabase login

# Link the local workspace to the staging project
npx supabase link --project-ref ultzosgvyykxsxndblwk
```

### 2. Apply Migrations to Staging Database
```bash
# Push migrations 0000 through 0003
npx supabase db push
```

### 3. Configure Edge Function Secrets & Deploy
```bash
# Set server secrets for staging Edge Functions
npx supabase secrets set --project-ref ultzosgvyykxsxndblwk GEMINI_API_KEY=<staging-gemini-key>
npx supabase secrets set --project-ref ultzosgvyykxsxndblwk GEMINI_MODEL=gemini-2.5-flash
npx supabase secrets set --project-ref ultzosgvyykxsxndblwk SUPABASE_SERVICE_ROLE_KEY=<staging-service-role-key>

# Deploy Edge Functions with JWT verification
npx supabase functions deploy process-video-ai --project-ref ultzosgvyykxsxndblwk
npx supabase functions deploy render-clip --project-ref ultzosgvyykxsxndblwk
```

### 4. Start Background Workers for Staging
```bash
# Option A: In Cloud (Railway / Render Docker Worker)
# Set environment variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY, NODE_ENV=staging
# CMD: node server/renderWorker.js --poll

# Option B: Run locally against staging using .env.staging
node --env-file=.env.staging server/renderWorker.js --poll
node --env-file=.env.staging server/aiWorker.js --poll
```

### 5. Build & Test Frontend for Staging
```bash
# Build staging SPA bundle
npm run build:staging

# Preview staging locally
npm run dev:staging
```

---

## 7. Security Findings & Protections

1. **Zero Secret Leakage:**
   - Both `server/aiWorker.js` and `server/renderWorker.js` log only truncated lease tokens (e.g., `token-uuid-1...`) and worker node IDs. They never print signed URLs, storage bearer tokens, or Gemini API keys.
2. **Fencing Guard Verification:**
   - In `renderWorker.js`, if `commit_render_job_results` returns `false`, `leaseRevoked = true` is set, orphaned storage uploads are removed, and the worker terminates without altering database status.
3. **Queue Security:**
   - All queue execution functions (`claim_next_worker_job`, `claim_next_render_job`, `update_worker_job_progress`, `commit_worker_job_results`, `commit_render_job_results`) are strictly revoked from `PUBLIC`, `anon`, and `authenticated`, restricted solely to `service_role`.

---

## 8. Verification Results

```bash
# 1. Full Vitest Test Suite (69/69 passed across 9 suites)
npm test
# Result: 9 passed, 69 passed, Duration: 7.28s, Exit Code: 0

# 2. TypeScript Static Type Check (tsc --noEmit)
npx tsc --noEmit
# Result: 0 errors, 0 warnings, Exit Code: 0

# 3. Production Build (Default mode)
npm run build
# Result: 1695 modules transformed in 10.13s, Exit Code: 0

# 4. Staging Build (Vite staging mode)
npm run build:staging
# Result: 1695 modules transformed in 10.42s, Exit Code: 0
```

---

## 9. Remaining Manual Steps (Awaiting Approval)

1. **Obtain Staging Service Role Key:** In the Supabase dashboard for `clipforge-staging` (`ultzosgvyykxsxndblwk`), navigate to **Project Settings -> API** and copy the `service_role` secret key.
2. **Create Local `.env.staging`:** Copy `.env.staging.example` to `.env.staging` and insert your staging `service_role` key and Gemini API key.
3. **Approve Staging Migration Push:** Once approved, execute `npx supabase link --project-ref ultzosgvyykxsxndblwk` and `npx supabase db push`.
