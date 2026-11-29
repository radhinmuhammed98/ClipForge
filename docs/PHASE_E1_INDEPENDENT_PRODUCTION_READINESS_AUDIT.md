# CLIPFORGE — PHASE E.1
# Independent Production Readiness & Security Audit

**Audit Date:** 2026-11-28  
**Audit Scope:** Independent read-only code, migration, Edge Function, worker, infrastructure, frontend, and local test inspection across `c:/Users/Ismail KV/Desktop/Clipper`.  
**Execution Boundaries Observed:** Zero writes to application code or `.env*` files; zero migrations pushed; zero Edge Functions deployed; zero background workers or jobs started; production Supabase project (`hknzwvvjiwblzkcdkruh`) completely untouched.

---

## 1. Executive Verdict

### **CONDITIONALLY READY — Specific blockers remain.**

ClipForge's foundational multi-tenant security architecture (PostgreSQL Row-Level Security across all tables, AES-256-GCM BYOK encryption with tenant-bound AAD, `service_role`-only credential isolation, lease-fenced background queues, and fail-closed production ref checks in development/staging) is solidly engineered and passes `121` automated unit/FFmpeg tests cleanly.

However, **five blocking operational, security, and quota-enforcement gaps remain** that prevent safe unattended public SaaS launch today:
1. **Free-tier 50 MB / 500 MB upload and storage quotas can be bypassed directly against Supabase Storage** (`raw-videos` bucket limit is 2 GB, `sync_user_storage_usage()` trusts client-mutable `projects.file_size`, `rendered-clips` objects are uncounted, and `ByokService.checkUploadQuota` fails open).
2. **Production Docker/PaaS container startup failure (`resolveEnvFilePath`)**: setting `NODE_ENV=production` without a physical `.env.production` file on disk crashes both workers immediately even when secrets are injected via environment variables.
3. **SSRF DNS-rebinding / arbitrary URL risk in `yt-dlp` paths**: `process-video-ai` does not validate `source_url`, and `renderWorker.js` invokes `yt-dlp` on user-mutable `source_url` for any `https://` endpoint without DNS-resolved IP checks or YouTube host pinning.
4. **Permanently stuck jobs on max-attempt lease timeouts & render OOM risk**: `recover_stale_worker_jobs()` marks `worker_jobs` as `'failed'` at `attempts >= 3` without updating `projects.status` or `clips.status`, locking clips in `'rendering'` permanently; `renderWorker.js` also reads the entire rendered MP4 into RAM (`fs.readFileSync`) inside a `2 GB` container.
5. **Misleading / unimplemented product promises in UI**: choosing `auto_render` ("Auto-Clip & Full Render") does nothing beyond `ready_for_review` and sends no alerts; `Sidebar` hardcodes `"Cloud Workers • Active (Listening)"`; `SettingsPage` and `VideoSourceInput` still advertise `"2 GB"` upload limits.

---

## 2. Actual Architecture Assessment

### As-Built System Architecture
- **Frontend SPA (React + TypeScript + Vite):** Communicates with Supabase Auth, PostgREST (authenticated JWT + RLS), private Storage (`raw-videos`, `rendered-clips`), and three Deno Edge Functions (`manage-byok-key`, `process-video-ai`, `render-clip`).
- **Control Plane (Supabase PostgreSQL + Deno Edge Functions):**
  - Tables: `profiles`, `projects`, `clips`, `worker_jobs`, `user_ai_credentials`, `user_entitlements`, `user_usage_counters`, `security_events`.
  - Queue Admission & Fencing RPCs (`SECURITY DEFINER`, `SET search_path = ''`, `service_role` only): `admit_worker_job_with_quota`, `claim_next_worker_job`, `claim_next_render_job`, `heartbeat_worker_job`, `update_worker_job_progress`, `recover_stale_worker_jobs`, `commit_worker_job_results`, `commit_render_job_results`, `record_worker_completion_usage`, `sync_user_storage_usage`.
- **Data Plane (Node.js Worker Daemons):**
  - `server/aiWorker.js`: Claims `ai_analysis` jobs, decrypts `project.user_id`'s BYOK Gemini key in-memory, downloads uploaded videos or runs `yt-dlp` for YouTube links, calls Gemini Files API + `generateContent`, atomically commits validated clips.
  - `server/renderWorker.js`: Claims `ffmpeg_render` jobs (no Gemini key needed), generates `.ass` subtitles, spawns `ffmpeg` cleanly via argument arrays (`libx264`/`aac`), uploads output MP4s to `rendered-clips`, commits atomically.
- **What Matches Design vs. What Diverges:**
  - *Matches:* Multi-tenant DB RLS, BYOK AES-256-GCM encryption isolation, async worker queue separation, real FFmpeg/Gemini media pipeline.
  - *Diverges:* `auto_render` workflow is unimplemented on workers; Sidebar worker status indicator is hardcoded rather than live telemetry; client-side/advisory storage caps (`50 MB` / `500 MB`) are not enforced at Supabase Storage RLS or `worker_jobs` admission boundaries.

---

## 3. Domain-by-Domain Audit Findings

All findings below include severity, file/line references, verified evidence, impact, remediation, and whether they block public launch.

### A. Authentication and Multi-Tenancy

1. **[MEDIUM] No Self-Service Account Deletion or Storage Purge Workflow**
   - **File & Lines:** `src/pages/SettingsPage.tsx#L343-L385`, `src/contexts/AuthContext.tsx#L1-L326`, `supabase/functions/`
   - **Evidence:** Neither Settings UI nor any Edge Function exposes an account deletion action. While PostgreSQL foreign keys specify `ON DELETE CASCADE` from `auth.users` -> `profiles` -> `projects`/`clips`/`user_ai_credentials`, deleting a user record does not automatically remove their binary objects in `raw-videos/*` and `rendered-clips/*`.
   - **Exploitability / Impact:** Compliance gap (GDPR/CCPA right-to-erasure) and orphaned storage growth for churned users.
   - **Recommended Remediation:** Add an authenticated `delete-account` Edge Function (`service_role`) that purges storage objects under `${user.id}/*` in both buckets, clears Gemini credentials, and calls `auth.admin.deleteUser(user.id)`.
   - **Blocks Public Launch?** No (strongly recommended for public launch; required for strict GDPR).

2. **[LOW] Unrestricted Column-Level `UPDATE` on `public.clips` and `public.projects`**
   - **File & Lines:** `supabase/migrations/20261122000000_initial_schema.sql#L218-L244`, `supabase/migrations/20261122000002_add_m03_ai_columns.sql#L304-L310`
   - **Evidence:** Authenticated users are granted row-level `UPDATE` on all columns of `projects` and `clips`. A user can directly mutate `projects.file_size`, `projects.storage_path`, `clips.status`, `clips.storage_path`, or `clips.virality_score`. (Cross-user storage download is still prevented by Storage RLS `(storage.foldername(name))[1] = auth.uid()::text` and worker `assertUserScopedStoragePath()`.)
   - **Exploitability / Impact:** Enables storage quota forgery via `projects.file_size` tampering (see Section C, Finding #1) and injecting arbitrary `external-url://` + `source_url` state.
   - **Recommended Remediation:** Restrict writable columns with `BEFORE UPDATE` triggers or column-level `GRANT UPDATE (...)`, keeping `file_size`, `clip_count`, `status`, and `storage_path` immutable outside trusted RPCs/Edge Functions.
   - **Blocks Public Launch?** Contributes directly to the High quota-bypass blocker below.

3. **[INFO] Cross-Tenant DB & Storage Access Controls Verified Strong**
   - **File & Lines:** `supabase/migrations/20261122000001_fix_cross_user_project_ownership.sql#L10-L47`, `supabase/migrations/20261122000000_initial_schema.sql#L280-L307`, `supabase/migrations/20261122000003_add_m04_rendering.sql#L26-L53`, `supabase/functions/process-video-ai/index.ts#L70-L89`, `supabase/functions/render-clip/index.ts#L71-L105`
   - **Evidence:** Parent-project ownership checks prevent IDOR clip/job injection; Edge Functions enforce `eq('user_id', user.id)` plus `isUserOwnedStoragePath()`; `worker_jobs` client `INSERT`/`UPDATE`/`DELETE` and `user_ai_credentials` access are completely revoked from `PUBLIC, anon, authenticated`.

---

### B. BYOK Gemini Security

4. **[MEDIUM] Missing Rate Limit on `manage-byok-key` `test` Action & Validation Race Condition**
   - **File & Lines:** `supabase/functions/manage-byok-key/index.ts#L226-L295,L297-L340`
   - **Evidence:** `validate_and_save` enforces `MAX_KEY_VALIDATIONS_PER_MIN = 10` (lines 228–241), whereas `action === 'test'` (which also performs outbound `fetch` to Google Gemini API using decrypted stored keys) has **no rate-limit check**. Furthermore, `validate_and_save` logs `byok_key_saved`/`byok_validation_failed` *after* awaiting Google's response, permitting concurrent burst requests to pass the `< 10` check simultaneously.
   - **Exploitability / Impact:** Authenticated user can abuse the Edge Function as an unthrottled relay to Google's API.
   - **Recommended Remediation:** Apply atomic rate-limit checking before outbound `fetch` for both `validate_and_save` and `test` (recording attempt timestamps upfront or via RPC).
   - **Blocks Public Launch?** No (high-value hardening).

5. **[MEDIUM] Gemini API Key Passed in URL Query Parameter + Unredacted Catch Logs**
   - **File & Lines:** `server/aiWorker.js#L279,L478,L578,L815`, `server/aiMediaPipeline.js#L410,L469,L496`, `server/renderWorker.js#L465,L526,L640,L976`
   - **Evidence:** `aiWorker.js#L578` and `aiMediaPipeline.js` pass `${userGeminiKey}` in the URL query string (`?key=...`) rather than Google's `x-goog-api-key` HTTP header. While `redactSensitiveText()` strips `?key=` and `AIza...` inside `logWorkerEvent()`, multiple `console.warn`/`console.error` catch handlers log raw `err.message` without `redactSensitiveText()`.
   - **Exploitability / Impact:** If Node's `fetch` or a proxy includes the request URL inside a thrown exception message caught by an unredacted `console.warn`, the customer's decrypted Gemini key could be emitted to worker stdout/logs.
   - **Recommended Remediation:** Switch Gemini REST & Files API calls to pass `x-goog-api-key` in request headers instead of URL query strings, and wrap every logged error string with `redactSensitiveText()`.
   - **Blocks Public Launch?** No (must fix shortly; low-effort high-impact defense-in-depth).

6. **[MEDIUM] Per-Origin CORS Defaults to Wildcard (`*`) When `ALLOWED_ORIGIN` Is Unset**
   - **File & Lines:** `supabase/functions/manage-byok-key/index.ts#L10`, `supabase/functions/process-video-ai/index.ts#L8`, `supabase/functions/render-clip/index.ts#L8`
   - **Evidence:** `Deno.env.get('ALLOWED_ORIGIN') || '*'`. If `ALLOWED_ORIGIN` is omitted in production secrets, any web origin receives CORS allowance.
   - **Recommended Remediation:** Require `ALLOWED_ORIGIN` explicitly in production deployments (fail-closed or match allowlist).
   - **Blocks Public Launch?** No (must configure `ALLOWED_ORIGIN` in production launch checklist).

7. **[INFO] Core BYOK Encryption & Tenant AAD Binding Verified Sound**
   - **File & Lines:** `supabase/functions/_shared/cryptoByok.ts#L70-L132`, `server/cryptoByok.js#L1-L173`, `server/aiWorker.js#L308-L333,L619-L629,L808-L819`
   - **Evidence:** AES-256-GCM uses unique random 12-byte IVs, 16-byte tags, versioned master key rings (`_V1`, `_V2`), and tenant AAD (`${userId}:${provider}:v${version}`). Keys are never written to browser `localStorage`, decrypted only inside `aiWorker.js` for `project.user_id`, invalidated on Google HTTP `400/401/403` invalid-key errors, and cleared (`userGeminiKey = null`) in `finally`. Note: master key recovery relies on retaining previous `BYOK_ENCRYPTION_KEY_V<n>` secrets alongside the new active version (`docs/PHASE_E_PUBLIC_SAAS_IMPLEMENTATION_REPORT.md` Section 7.C).

---

### C. Usage Limits and Public SaaS Economics

8. **[HIGH — LAUNCH BLOCKER] Storage Quota & 50 MB File-Size Limits Can Be Bypassed via Direct Storage API & Client-Mutable `projects.file_size`**
   - **File & Lines:** `supabase/migrations/20261122000000_initial_schema.sql#L266-L287`, `supabase/migrations/20261122000003_add_m04_rendering.sql#L12-L23`, `supabase/migrations/20261128000000_phase_e_byok_quotas.sql#L166-L307,L342-L374`, `supabase/functions/manage-byok-key/index.ts#L184-L224`, `supabase/functions/process-video-ai/index.ts#L140-L179`, `src/services/byokService.ts#L157-L180`, `server/aiMediaPipeline.js#L24`, `server/renderWorker.js#L96`
   - **Evidence:**
     1. `raw-videos` bucket configures `file_size_limit = 2147483648` (**2 GB**), while `storage.objects` `INSERT` RLS checks only folder prefix `auth.uid()`.
     2. Calling `manage-byok-key` `check_upload_quota` is a voluntary frontend step (`byokService.ts#L178` even returns `{ allowed: true }` on network error!). An attacker calling Supabase Storage REST API directly bypasses `check_upload_quota` completely.
     3. `sync_user_storage_usage()` computes `SUM(projects.file_size)` from user-writable `public.projects`, never inspects authoritative `storage.objects.metadata->>'size'`, and excludes `rendered-clips` (which permits up to `500 MB` per clip).
     4. `admit_worker_job_with_quota()` never rejects jobs when `total_storage_bytes > max_storage_bytes` or when the underlying `raw-videos` object exceeds `max_upload_size_bytes`.
     5. Worker caps (`MAX_SOURCE_DOWNLOAD_BYTES = 500 MB` in `aiMediaPipeline.js`, `MAX_SOURCE_SIZE_BYTES = 2 GB` in `renderWorker.js`) still download up to 500 MB / 2 GB for `50 MB` free-tier accounts.
   - **Exploitability / Impact:** Trivial cost-exhaustion attack: any free user can upload dozens of 2 GB files directly to `raw-videos`, exhaust Supabase Storage and worker bandwidth/CPU, and force `ffmpeg` rendering up to 500 MB per clip while appearing under quota.
   - **Recommended Remediation:**
     - Enforce per-tier `max_upload_size_bytes` and `max_storage_bytes` authoritatively via signed upload URLs issued server-side (or a `storage.objects` RLS/trigger checking `(metadata->>'size')::bigint` and total bytes across both buckets in `storage.objects`).
     - Have `sync_user_storage_usage()` sum `storage.objects` directly across `raw-videos` and `rendered-clips` for `${userId}/%`, and block job admission in `process-video-ai` and `render-clip` if source object size > `max_upload_size_bytes` or total storage > `max_storage_bytes`.
     - Align `raw-videos` bucket limit and worker download caps with the highest permitted plan limit.
   - **Blocks Public Launch?** **YES.**

---

### D. AI Processing Pipeline & Reliability

9. **[HIGH — LAUNCH BLOCKER] SSRF via DNS Rebinding / Unvalidated External `yt-dlp` URLs**
   - **File & Lines:** `supabase/functions/process-video-ai/index.ts#L12-L20,L84-L89`, `server/workerEnv.js#L468-L521`, `server/aiWorker.js#L351-L484`, `server/renderWorker.js#L583-L632`
   - **Evidence:** `process-video-ai` validates `storage_path` only (`isUserOwnedStoragePath(null)` passes), never validating `project.source_url`. In `renderWorker.js#L583-L597`, if `project.storage_path` is `'external-url://...'` (user-editable via `projects` RLS), `yt-dlp` executes on **any** `https://` `source_url` (not limited to YouTube). `assertSafeExternalMediaUrl()` inspects only the URL literal string and does not resolve DNS records against private/link-local IPs or prevent HTTP 30x redirects inside `yt-dlp`.
   - **Exploitability / Impact:** An authenticated attacker can point `source_url` at a domain resolving via DNS rebinding (or redirecting) to internal cloud metadata/VPC endpoints (`169.254.169.254`, `10.0.0.0/8`, `127.0.0.1`), probing/exfiltrating via worker error logs or FFmpeg/yt-dlp behavior, and bypassing YouTube-only expectations.
   - **Recommended Remediation:** Validate an explicit external domain allowlist (e.g., `youtube.com`, `youtu.be`) server-side in `process-video-ai`, `render-clip`, `aiWorker.js`, and `renderWorker.js`, disable arbitrary `https://` `yt-dlp` calls in `renderWorker.js`, and run workers with egress firewall rules blocking RFC1918/link-local metadata ranges (`169.254.169.254`).
   - **Blocks Public Launch?** **YES.**

10. **[HIGH] Stale Timed-Out Jobs Reaching `attempts >= 3` Leave `projects` / `clips` Permanently Stuck**
    - **File & Lines:** `supabase/migrations/20261122000002_add_m03_ai_columns.sql#L138-L145`, `src/pages/MyClipsPage.tsx#L507`
    - **Evidence:** `recover_stale_worker_jobs()` updates `worker_jobs.status = 'failed'` when `attempts >= 3` and heartbeat timed out, **but performs zero updates on `public.projects` or `public.clips`**. Consequently, `projects.status` remains stuck in `'analyzing'` and `clips.status` remains stuck in `'rendering'`. In `MyClipsPage.tsx#L507`, `disabled={renderStatus === 'rendering'}` permanently locks the user out of retrying the render.
    - **Exploitability / Impact:** Any worker crash or OOM kill on the 3rd attempt bricks that project/clip in the user UI forever.
    - **Recommended Remediation:** Extend `recover_stale_worker_jobs()` to also set `projects.status = 'failed'` (for `'ai_analysis'`) and `clips.status = 'failed'` (for `'ffmpeg_render'`) atomically when marking a stale job `'failed'`, and reset to `'queued'`/`'ready'` on retry reset (`attempts < 3`).
    - **Blocks Public Launch?** **YES** (reliability blocker under real worker restarts/crashes).

11. **[HIGH] `renderWorker.js` Buffers Full Output MP4 in Heap (`fs.readFileSync`) Inside `2 GB` Container**
    - **File & Lines:** `server/renderWorker.js#L770`, `docker-compose.workers.yml#L35`
    - **Evidence:** `const renderedBuffer = fs.readFileSync(outputVideoPath);` loads the entire rendered MP4 into Node.js memory before calling `.upload(...)`. Note that `supabase/migrations/20261122000003_add_m04_rendering.sql#L17` permits up to `500 MB` outputs, and `docker-compose.workers.yml` allocates `mem_limit: 2g` for FFmpeg + Node together.
    - **Exploitability / Impact:** Concurrent/repeated large renders or V8 buffer overhead can OOM-kill the `render-worker` container mid-upload, triggering finding #10 after 3 attempts.
    - **Recommended Remediation:** Stream uploads from disk (`fs.createReadStream(outputVideoPath)` / `duplex: 'half'` or signed upload PUT) instead of `fs.readFileSync`.
    - **Blocks Public Launch?** Recommended pre-launch fix (especially while container is `2 GB`).

12. **[MEDIUM] Silent Degradation to Hallucinated `metadata_only` Clips When `yt-dlp` Fails**
    - **File & Lines:** `server/aiWorker.js#L477-L527`
    - **Evidence:** When `yt-dlp` fails (which occurs frequently from cloud/datacenter IP ranges due to YouTube anti-bot protection), line 478 catches the error, logs a warning, sets `uploadedGeminiMedia = null`, and invokes Gemini with `Media Source Mode: metadata_only` using only the project title string — then inserts synthetic timestamped clips into `public.clips` as if real analysis succeeded.
    - **Exploitability / Impact:** Public SaaS users pasting YouTube links receive hallucinated clip timestamps and quotes that do not match the actual video.
    - **Recommended Remediation:** Fail clearly with an actionable message instructing the user to upload the MP4 file directly (or gate `metadata_only` behind explicit opt-in), rather than saving fabricated timestamps as real AI discoveries.

13. **[MEDIUM] Zero Retry Backoff Delay on Transient Worker Errors**
    - **File & Lines:** `server/aiWorker.js#L776-L788`, `server/renderWorker.js#L875-L887`, `supabase/migrations/20261122000002_add_m03_ai_columns.sql#L66-L70`
    - **Evidence:** On transient `429`/`503`/network failures when `attempts < 3`, workers immediately revert `worker_jobs.status = 'pending'`. `claim_next_worker_job` / `claim_next_render_job` have no `next_retry_at` cooldown column, so `--poll` re-claims and exhausts all 3 attempts within seconds.
    - **Recommended Remediation:** Add `next_retry_at TIMESTAMPTZ` with exponential backoff (`+15s`, `+60s`) before re-claiming.

14. **[LOW] Temporary Scratch Files on Repeated `process-video-ai` Orphaned `raw-videos` Upload Failure**
    - **File & Lines:** `src/services/projectService.ts#L424-L495`
    - **Evidence:** `ProjectService.createProject()` uploads the file to `raw-videos` first and inserts `public.projects` afterward. If DB insert fails, the uploaded object is not deleted in a catch block.
    - **Recommended Remediation:** Clean up the newly uploaded object if `projects` insert fails.

---

### E. Frontend and Product Completeness

15. **[HIGH — LAUNCH BLOCKER] Unimplemented `auto_render` Workflow & Misleading Worker/Quota UI Copy**
    - **File & Lines:** `src/components/project/WorkflowSelector.tsx#L82-L133`, `src/components/layout/Sidebar.tsx#L181-L191`, `src/pages/SettingsPage.tsx#L502-L504,L515-L517`, `src/components/project/VideoSourceInput.tsx#L188`, `src/pages/NewProjectPage.tsx#L343`
    - **Evidence:**
      - `WorkflowSelector.tsx` offers `"Auto-Clip & Full Render"` (`auto_render`: "Cloud AI extracts the top 5 viral hooks, formats captions, renders MP4s, and sends an alert when files are ready to download"), yet neither `aiWorker.js` nor `commit_worker_job_results` inspects `project.workflow`. Selecting `auto_render` never auto-renders or alerts.
      - `Sidebar.tsx#L188-L190` hardcodes `"Cloud Workers • Active (Listening)"` even when workers are offline or unconfigured.
      - `SettingsPage.tsx#L503` and `VideoSourceInput.tsx#L188` display `"2 GB Max File Size"` / `"Up to 2 GB"` while free-tier users are capped at `50 MB`.
      - `NewProjectPage.tsx#L343` references `"cloud GPU containers"` whereas workers run CPU `libx264` containers (`docker-compose.workers.yml`).
    - **Exploitability / Impact:** Users choose `auto_render` and wait indefinitely expecting rendered downloads; free users try uploading >50 MB files before failing quota checks; users believe workers are online when queues stall.
    - **Recommended Remediation:** Either implement `auto_render` chaining on `aiWorker.js` or remove/mark it `"Coming Soon"`; drive the upload limit badge dynamically from `byokSummary.entitlements.max_upload_size_bytes`; replace hardcoded `"Active (Listening)"` with real health/queue telemetry or remove the misleading pill.
    - **Blocks Public Launch?** **YES** (`auto_render` broken feature + false worker status / 2 GB claims).

16. **[MEDIUM] Trim & Hook Edits in Review Studio Can Be Bypassed/Overridden During Render**
    - **File & Lines:** `src/pages/MyClipsPage.tsx#L170-L230`, `src/services/projectService.ts#L938-L942`, `server/renderWorker.js#L695`
    - **Evidence:** Modifying Start/End times or Hook text in `MyClipsPage` and clicking `Render Video (FFmpeg)` directly does not persist unsaved form edits (`render-clip` reads DB `start_time`/`end_time`). Additionally, `ProjectService.updateClip` updates `clips.hook` and `clips.summary`, while `renderWorker.js#L695` prioritizes `clip.transcript_excerpt` before `clip.hook` when `transcript.segments` is empty — causing edited hook text not to appear in burned subtitles.
    - **Recommended Remediation:** Auto-save (or warn on dirty state) before dispatching `render-clip`, and update `transcript_excerpt` / align subtitle fallback precedence cleanly.

17. **[LOW] Dead Legacy Code (`CloudWorkerClient` Mock / Demo Sandbox Data / Uncleared File State)**
    - **File & Lines:** `src/services/api.ts#L17-L60`, `src/contexts/AuthContext.tsx#L31-L43`, `src/services/projectService.ts#L35-L180`, `src/pages/NewProjectPage.tsx#L207-L209`, `src/services/ai/geminiClient.ts`, `src/services/ai/openRouterClient.ts`
    - **Evidence:** When `isSupabaseConfigured()` is `true` (production/staging builds), `AuthContext` and `ProjectService` cleanly suppress `DEMO_PROFILE` / `INITIAL_PROJECTS` / `INITIAL_CLIPS`. However, legacy M01 mock `CloudWorkerClient`, `OPENROUTER_API_URL` client modules, and `Alex Vance` demo defaults remain in source, and clearing an uploaded file in `VideoSourceInput` (`onChange(..., undefined)`) leaves `selectedFile` populated in `NewProjectPage.tsx#L207`. Also `vite build` warns that `dist/assets/index-Dzue7XJa.js` is `529.54 kB` (>500 kB chunk warning).

---

### F. Infrastructure and Deployment

18. **[HIGH — LAUNCH BLOCKER] `resolveEnvFilePath()` Crashes Workers When `NODE_ENV=production` Is Set Without `.env.production` File**
    - **File & Lines:** `server/workerEnv.js#L80-L103`, `Dockerfile.worker#L27`, `docker-compose.workers.yml#L2,L13-L16`, `server/runProductionWorker.js#L24-L27`
    - **Evidence:** `Dockerfile.worker` sets `ENV NODE_ENV=production` and `docker-compose.workers.yml` assumes secret injection via environment (`# Inject secrets via CI/vault environment`). Yet in `server/workerEnv.js#L80-L103`, whenever `ENV_FILE` is unset and `NODE_ENV` is set, `resolveEnvFilePath` checks `.env.production` / `.env.production.local` on disk and **throws a fatal startup error** if neither file exists — completely ignoring that `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `BYOK_ENCRYPTION_KEY_V1` may already be present in `process.env`!
    - **Exploitability / Impact:** Any standard containerized deployment (Cloud Run, Fly.io, ECS, Kubernetes, Railway, Render) without a baked/mounted `.env.production` file fails to boot.
    - **Recommended Remediation:** Allow `NODE_ENV=production` in `resolveEnvFilePath` to continue with `null` (env-only mode) whenever required variables (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `BYOK_ENCRYPTION_KEY_V1`) are present in `process.env`, while preserving strict prohibition against silent fallback to `.env`.
    - **Blocks Public Launch?** **YES.**

19. **[MEDIUM] `Dockerfile.worker` Unpinned `yt-dlp` Binary & Missing AI Worker Binary Preflight Check**
    - **File & Lines:** `Dockerfile.worker#L11-L12`, `server/aiWorker.js#L825-L864`, `server/renderWorker.js#L84-L89`
    - **Evidence:** `Dockerfile.worker#L11` curls `yt-dlp/releases/latest/download/yt-dlp` with no pinned release version or SHA-256 checksum verification (supply-chain integrity gap). Meanwhile, `renderWorker.js` verifies `ffmpeg -version` at boot, whereas `aiWorker.js` runs without verifying `ffmpeg`, `ffprobe`, or `yt-dlp` on `PATH` (and `/health` returns static `200 OK` even if DB connectivity drops or binaries are missing).
    - **Recommended Remediation:** Pin `yt-dlp` release version + verify SHA-256 hash during Docker build; verify `ffmpeg`/`ffprobe`/`yt-dlp` at `aiWorker.js` boot and check DB/runtime readiness in `/health`.

20. **[INFO] Local Runtime vs Production Container Node Version & Tracked Media Bloat**
    - **Evidence:** Local machine executes Node `v18.20.5` (`@supabase/supabase-js` emits Node < 20 deprecation warnings); `package.json` specifies `engines.node >= 20.0.0` and `Dockerfile.worker` targets `node:20-bookworm-slim` (must build & test container before launch). Additionally, `git ls-files` shows `renders/*.mp4` committed to the repository (`GTA6_Clip*.mp4`, `yt_lMTOQVK9NRY.mp4`), bloating repo clones/builds.

---

### G. Database and Migration Safety

21. **[LOW] `public.set_updated_at()` Trigger Function Lacks Explicit `SET search_path = ''`**
    - **File & Lines:** `supabase/migrations/20261122000000_initial_schema.sql#L69-L75`
    - **Evidence:** Unlike all `SECURITY DEFINER` RPCs in `0002`, `0003`, and `20261128000000`, trigger function `public.set_updated_at()` omits `SET search_path = ''` (standard Supabase Database Linter `function_search_path_mutable` warning, though it runs as `SECURITY INVOKER` using `NOW()`).

22. **[INFO] Migration Ordering, Privileges, and Schema Integrity Verified Sound**
    - **Files:** `20261122000000` -> `20261122000001` -> `20261122000002` -> `20261122000003` -> `20261128000000`
    - **Evidence:** Ordering is strictly monotonic and idempotent (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`, backfill of existing `profiles` into `user_entitlements` & `user_usage_counters`). All `SECURITY DEFINER` RPCs declare `SET search_path = ''`, qualify objects (`public.*`, `pg_catalog.*`), revoke execution from `PUBLIC, anon, authenticated`, and grant exclusively to `service_role`. Foreign keys and indexes exist on `(user_id)`, `(project_id)`, `(status, lease_token)`, `(status, last_heartbeat_at)`, and `(user_id, created_at DESC)`. Rollback steps are documented in `docs/PHASE_E_PUBLIC_SAAS_IMPLEMENTATION_REPORT.md` Section 7.D.

---

## 4. Prioritized Defect Matrix

### Critical Vulnerabilities (Severity: CRITICAL)
- **None identified** in authentication, tenant credential decryption, or direct cross-user table/bucket isolation (`user_ai_credentials`, tenant AAD AES-256-GCM, and `auth.uid()` RLS held up under direct audit).

### High-Priority Issues (Must Fix Before Public Launch)
1. **[HIGH — BLOCKER]** Storage quota (`500 MB`) & file size (`50 MB`) bypass via direct Supabase Storage uploads + client-mutable `projects.file_size` + `byokService.ts` fail-open catch + uncounted `rendered-clips` (Finding #8).
2. **[HIGH — BLOCKER]** Worker startup crash in container/PaaS deployments when `NODE_ENV=production` lacks a local `.env.production` file (`server/workerEnv.js#L80-L103`, Finding #18).
3. **[HIGH — BLOCKER]** SSRF / DNS-rebinding & arbitrary `https://` `yt-dlp` execution risk (`process-video-ai` lacks `source_url` allowlist; `renderWorker.js` allows any HTTPS URL with `external-url://` path, Finding #9).
4. **[HIGH — BLOCKER]** Stale timed-out jobs at `attempts >= 3` leave `projects.status` / `clips.status` permanently stuck, disabling render retries in UI (Finding #10).
5. **[HIGH — BLOCKER]** Broken/misleading UX: `auto_render` workflow is unimplemented on backend, Sidebar hardcodes `"Active (Listening)"`, Settings/Upload claim `"2 GB"` instead of plan quota (Finding #15).
6. **[HIGH]** `renderWorker.js` buffers full rendered MP4 into RAM (`fs.readFileSync`) inside a `2 GB` container (Finding #11).

### Medium-Priority Improvements (Pre-Launch / Early Public Beta)
7. **[MEDIUM]** Unthrottled `manage-byok-key` `action === 'test'` and concurrent validation burst race (Finding #4).
8. **[MEDIUM]** Gemini API key passed in URL `?key=` instead of `x-goog-api-key` header + unredacted `err.message` in catch `console.warn`s (Finding #5).
9. **[MEDIUM]** Silent fallback to hallucinated `metadata_only` clips when `yt-dlp` fails on cloud IPs (Finding #12).
10. **[MEDIUM]** No self-service account deletion & storage bucket erasure flow (Finding #1).
11. **[MEDIUM]** No exponential retry backoff cooldown (`next_retry_at`) on transient job failures (Finding #13).
12. **[MEDIUM]** Edge Function `ALLOWED_ORIGIN` defaults to `*` when unset (Finding #6).
13. **[MEDIUM]** Review Studio unsaved edits vs Render dispatch / `transcript_excerpt` overwrite mismatch (Finding #16).
14. **[MEDIUM]** Unpinned `yt-dlp` binary download in `Dockerfile.worker` + missing startup dependency checks in `aiWorker.js` (Finding #19).

### Low / Informational Findings
15. **[LOW]** Column-unrestricted `UPDATE` on `projects`/`clips` (Finding #2); `set_updated_at()` missing `SET search_path = ''` (Finding #21); orphaned `raw-videos` object on project DB insert failure (Finding #14); dead legacy mock code (`src/services/api.ts`), `selectedFile` clear bug, and `renders/*.mp4` tracked in Git (Findings #17, #20).

---

## 5. Independent Verification Matrix

### 1. Tests Actually Executed During This Audit
| Check | Scope | Result | Notes |
| --- | --- | --- | --- |
| `npm audit --omit=dev` | Production npm dependency tree | **PASS (0 vulnerabilities)** | Exited `0`. DevDependencies excluded intentionally. |
| `npm test` (`vitest run`, `task-5146`) | `13` test files, `121` tests (`tests/*.test.ts`) | **PASS (121/121, 0 skipped)** | Covers SQL AST parsing & privilege checks, AES-256-GCM BYOK crypto, magic-byte validation, lease/shutdown worker logic, FFmpeg vertical/ASS rendering (`23.19s`). |
| `npx tsc --noEmit` & `npm run build` | TypeScript compilation & Vite production bundle | **PASS (`0` errors)** | Built `dist/` in `12.79s`; Vite warned `index-Dzue7XJa.js` is `529.54 kB` (>500 kB). |
| Static Secret Scan (`Select-String`) | `src/`, `server/`, `supabase/`, `dist/` | **PASS (0 leaks)** | Confirmed zero `AIza...` literals, `service_role` keys, or `BYOK_ENCRYPTION_KEY*` values in client `src/` or compiled `dist/`. |
| `git ls-files` | Git-tracked workspace files | **PASS (flagged repo bloat)** | Verified `.env`, `.env.staging`, `.env.staging.local` are untracked/ignored; noted sample binaries `renders/*.mp4` are tracked. |

### 2. Tests Inspected But Not Executed in Phase E.1
- `supabase/tests/verify_m03_security.sql` (inspected; live SQL security verification suite against PostgreSQL roles).
- `verify_staging_phase_e.mjs` (reviewed from Phase E staging run; not re-executed during read-only Phase E.1).
- `Dockerfile.worker` & `docker-compose.workers.yml` build/container execution (no Docker build/runtime execution performed on Windows host).
- Interactive headless browser walkthrough of Phase E Auth/Settings/Quota UI screens against staging/build.

### 3. Behaviors Inferred vs. Verified Against Staging Evidence
- **Verified against existing staging evidence (from Phase E `task-5035` / `npx supabase functions list`):**
  - Staging (`ultzosgvyykxsxndblwk`) has `manage-byok-key` (v2), `render-clip` (v4), `process-video-ai` (v5) `ACTIVE` with `verify_jwt: true`, migration `20261128000000_phase_e_byok_quotas.sql` live, Deno-to-Node AES-256-GCM BYOK encryption/AAD isolation working, and cross-tenant project/dispatch denial verified.
- **Inferred from source code inspection (require remediation/live validation before cutover):**
  - Direct Supabase Storage REST quota bypass (`2 GB` bucket ceiling, client-mutable `file_size`), `resolveEnvFilePath` container crash without `.env.production` file, `recover_stale_worker_jobs()` stuck `projects`/`clips` state at `attempts >= 3`, SSRF `yt-dlp` risks, `fs.readFileSync` OOM risk, `auto_render` UI gap, and `metadata_only` YouTube fallback behavior.

---

## 6. Exact Production Deployment Prerequisites

Before authorizing any cutover to production (`hknzwvvjiwblzkcdkruh`), complete **Phase E.2 (Remediation)** and verify on staging:
1. Close all **5 High-Priority Blockers** (Findings #8, #9, #10, #15, #18) and stream rendered uploads (Finding #11).
2. Fix Medium security hygiene items (#4 unthrottled BYOK `test`, #5 `x-goog-api-key` header + catch redaction, #6 explicit `ALLOWED_ORIGIN`, #12 stop saving fabricated `metadata_only` clips on `yt-dlp` failure, #19 pinned `yt-dlp` checksum).
3. Build and smoke-test `Dockerfile.worker` (`node:20-bookworm-slim`) on Linux/Docker without any `.env.production` file mounted on disk (pure env injection), verifying `/health`, `aiWorker`, `renderWorker`, FFmpeg, and `yt-dlp`.
4. Execute an end-to-end live staging walkthrough (register -> verify email -> save BYOK key -> upload real MP4 -> run AI -> edit/trim -> FFmpeg render -> download MP4 -> verify quota counters & stale-job recovery).

---

## 7. Recommended Initial Production Architecture

For a reliable, cost-bounded public free-tier BYOK launch:
- **Frontend:** Deploy static Vite `dist/` to Vercel / Cloudflare Pages / Netlify with strict HTTPS and CSP headers; configure Supabase Auth Site URL + password recovery Redirect URLs + email verification enabled.
- **Database, Auth, Edge Functions & Storage:** Managed Supabase PostgreSQL + Auth + Storage (`raw-videos`, `rendered-clips`) + Edge Functions (`manage-byok-key`, `process-video-ai`, `render-clip`, plus `delete-account`), with `ALLOWED_ORIGIN` locked to your production domain and dedicated production `BYOK_ENCRYPTION_KEY_V1` stored solely in secrets vault.
- **Worker Compute Fleet (Separated Pools):**
  - 1–2 stateless **AI Worker** containers (`node:20`, `1–2 vCPU`, `1–2 GB RAM`, `/tmp` ephemeral tmpfs, outbound HTTPS only — egress firewall blocking RFC1918 & `169.254.169.254`).
  - 2+ **Render Worker** containers (`node:20`, `2–4 vCPU`, `4 GB RAM` recommended for concurrent 1080p `libx264` + streaming storage uploads, `/tmp` `6 GB` tmpfs).
- **Observability & Backups:** Enable Supabase PITR / automated daily PostgreSQL backups; ship structured JSON logs (`logWorkerEvent`) from worker stdout to log aggregation (Datadog / Better Stack / Grafana Loki) with alerting on HTTP `5xx`, `security_events` spikes, stuck jobs, and container restarts; monitor `/health` endpoints via uptime probe.

---

## 8. Final Launch Checklist

- [ ] **Phase E.2 Remediations Implemented & Tested on Staging:**
  - [ ] Server-authoritative storage size (`50 MB`) & bucket cap (`500 MB`) enforced across `storage.objects`, `sync_user_storage_usage()`, `process-video-ai`, and `render-clip`.
  - [ ] `workerEnv.js` supports pure env-var injection under `NODE_ENV=production` without requiring `.env.production` on disk.
  - [ ] External URL allowlist + SSRF/egress hardening added for `yt-dlp`; graceful failure instead of fabricated `metadata_only` clips.
  - [ ] `recover_stale_worker_jobs()` updates `projects.status` / `clips.status` cleanly when `attempts >= 3`; retry backoff (`next_retry_at`) added.
  - [ ] `renderWorker.js` streams MP4 uploads instead of full-file `fs.readFileSync`.
  - [ ] UI gaps fixed (`auto_render` removed or implemented, live/honest worker status badge, dynamic quota upload limits, `x-goog-api-key` headers, throttled BYOK `test`, `delete-account` flow).
- [ ] **Staging Pre-Cutover Verification:**
  - [ ] Docker Node 20 worker image built (`yt-dlp` SHA-256 pinned), healthchecked, and run against staging `ultzosgvyykxsxndblwk`.
  - [ ] Complete browser E2E test passed (registration -> BYOK -> upload -> AI -> review/edit -> FFmpeg render -> download -> delete).
- [ ] **Production Cutover (`hknzwvvjiwblzkcdkruh` — Separate Owner Authorization):**
  - [ ] Unique production 32-byte `BYOK_ENCRYPTION_KEY_V1` generated and stored in vault + Edge Function secrets (never reused from staging).
  - [ ] Migrations pushed, `ALLOWED_ORIGIN` set, Edge Functions deployed (`verify_jwt: true`), `verify_m03_security.sql` / Supabase security linter clean.
  - [ ] Production Supabase backups enabled, worker log alerts active, frontend `dist/` live, smoke test passed with zero plaintext secrets logged.
