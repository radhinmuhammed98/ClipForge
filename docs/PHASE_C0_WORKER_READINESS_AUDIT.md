# CLIPFORGE — PHASE C0: BACKGROUND WORKER READINESS AUDIT (READ-ONLY)

**Document Path:** `docs/PHASE_C0_WORKER_READINESS_AUDIT.md`  
**Artifact Path:** `C:\Users\Ismail KV\.gemini\antigravity\brain\8f27f5e6-054d-404b-910e-b023316e435a\PHASE_C0_WORKER_READINESS_AUDIT.md`  
**Audit Date:** November 24, 2026  
**Auditor:** Senior Backend Infrastructure Engineer & Production-Readiness Reviewer  
**Audit Mode:** Strictly READ-ONLY (No workers started, no queue jobs submitted, no DB mutations)  
**Target Staging Project:** `clipforge-staging` (`ultzosgvyykxsxndblwk`, Region: `ap-southeast-1`)  
**Preserved Production Project:** `hknzwvvjiwblzkcdkruh` (100% Isolated & Untouched)  

---

## 1. Executive Summary

With Phase A (database migrations 0000–0003) and Phase B (Edge Functions `process-video-ai` and `render-clip` deployed and verified `ACTIVE`) successfully completed on `clipforge-staging` (`ultzosgvyykxsxndblwk`), this audit evaluates the readiness of the two background worker daemons:

1. **AI Worker Daemon:** [`server/aiWorker.js`](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiWorker.js)
2. **Video Render Worker Daemon:** [`server/renderWorker.js`](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js)

### Overall Readiness Verdict: **CONDITIONAL PASS (1 Operational Blocker to enforce prior to execution)**

* **Architecture & Queue Fencing (PASS):** Both daemons implement robust pessimistic distributed locking using PostgreSQL `FOR UPDATE SKIP LOCKED` RPCs, UUID `lease_token` validation, active 15s heartbeats, and transactional result commits.
* **Database & Schema Alignment (PASS):** 100% parameter and type alignment with the 7 `SECURITY DEFINER` RPCs deployed in Phase A.
* **System Tooling (PASS):** System FFmpeg (`v61.20.100`) is verified present on Windows PATH with `libass` and `libx264` enabled.
* **Test Suite (PASS):** 71/71 tests passing; TypeScript static checks exit 0 with zero errors.
* **Operational Blocker (BLOCKER B-01):** Default environment file fallback in both workers defaults to `.env`, which points to **production** (`hknzwvvjiwblzkcdkruh`). Workers targeting staging must be launched with explicit `ENV_FILE=.env.staging` or `NODE_ENV=staging` to prevent accidental production connection.

---

## 2. Files Inspected

* `server/aiWorker.js` (663 lines)
* `server/renderWorker.js` (826 lines)
* `supabase/migrations/20261122000000_initial_schema.sql` (Initial tables, RLS, storage buckets)
* `supabase/migrations/20261122000001_fix_cross_user_project_ownership.sql` (Security hardening)
* `supabase/migrations/20261122000002_add_m03_ai_columns.sql` (AI columns, queue RPCs)
* `supabase/migrations/20261122000003_add_m04_rendering.sql` (Rendering queue RPCs, private storage bucket)
* `package.json` & `package-lock.json`
* `.env.staging` (Staging environment definitions)
* `.env` (Local development / production references)

---

## 3. AI Worker Audit Findings (`server/aiWorker.js`)

| Component / Requirement | Audit Observation | Classification |
|---|---|---|
| **Job Claiming RPC** | Calls `claim_next_worker_job({ p_worker_id: workerNodeId })` using `FOR UPDATE SKIP LOCKED`. Client fallback query exists if RPC fails. | **PASS** |
| **Lease-Token Distributed Fencing** | Unique UUID lease generated upon claim. Passed to heartbeat and commit RPCs. Expired workers cannot write results or modify status. | **PASS** |
| **Heartbeat Scheduling** | Runs every 15,000ms (`HEARTBEAT_INTERVAL_MS`). Calls `heartbeat_worker_job`. If heartbeat returns `false` (lease revoked), triggers `abortController.abort()` to terminate in-flight HTTP requests. | **PASS** |
| **Stale-Job Recovery** | Watchdog runs `recover_stale_worker_jobs({ p_timeout_minutes: 15 })` every 6 poll loops (~30s). Max attempts = 3. Re-queues if `< 3`; marks `failed` if `>= 3`. | **PASS** |
| **Idempotency & Concurrency Guard** | Atomic row locking ensures zero duplicate claims across multiple worker instances. | **PASS** |
| **AI Output Validation** | `validateAndCleanClips()` enforces minimum 10-second duration, bounds start/end within video duration, rounds to millisecond precision (`Math.round(t * 1000) / 1000`), deduplicates overlapping moments keeping highest virality score. If zero valid clips, throws error instead of committing corrupt data. | **PASS** |
| **Atomic Result Commitment** | Calls `commit_worker_job_results` RPC. Deletes previous draft clips, inserts validated clips into `public.clips`, sets `projects.status = 'ready_for_review'`, and marks `worker_jobs.status = 'completed'` in a single ACID transaction. | **PASS** |
| **Multimodal Video Processing vs. Metadata** | The worker creates a signed URL for `storage_path` in Stage 2, but Stage 3 sends text metadata/premise to Gemini (`contents: [{ role: 'user', parts: [{ text: ... }] }]`). It does not upload video binaries via Gemini Files API. `temporaryFilesToDelete` is never populated. | **WARNING** |
| **Graceful Shutdown (Signal Handling)** | `aiWorker.js` lacks `SIGINT` / `SIGTERM` handlers. Killing the worker mid-flight leaves the job in `processing` until the 15-minute lease watchdog recovers it. | **WARNING** |
| **Fallback Lease Token Format** | Line 273 uses `const leaseToken = job.lease_token \|\| 'token-${Date.now()}';`. If ever hit, passing non-UUID text to PostgreSQL `p_lease_token uuid` would trigger a syntax error. (Mitigated because RPC always generates valid UUID). | **WARNING** |

---

## 4. Render Worker Audit Findings (`server/renderWorker.js`)

| Component / Requirement | Audit Observation | Classification |
|---|---|---|
| **Render-Job Claiming RPC** | Calls `claim_next_render_job({ p_worker_id: workerNodeId })` specifically claiming `job_type = 'ffmpeg_render'` with `attempts < 3`. | **PASS** |
| **Lease-Token Distributed Fencing** | Validates lease token on each heartbeat and before storage upload. If lease is revoked, calls `abortController.abort()` which passes signal directly to `spawn('ffmpeg')`. | **PASS** |
| **Heartbeat & Real-Time Progress** | Calls `update_worker_job_progress` every 15s. Progress increments continuously: 10% (validation), 20% (downloading), 30% (download complete), 35% (ASS generated), 40%–85% (parsed dynamically from FFmpeg stderr `time=`), 90% (uploading), 100% (committed). | **PASS** |
| **FFmpeg Execution Safety** | Invokes FFmpeg via `spawn('ffmpeg', args, { cwd: tempDir, signal })`. Uses structured CLI argument array with zero shell string interpolation. | **PASS** |
| **Accurate Trimming & Aspect Ratio** | Trims using `-ss` and `-to` with `-accurate_seek`. Center-crops to 1080x1920 (9:16) or applies blur-padded background. Encodes with `libx264`, `crf 22`, `aac 192k`, and `+faststart` for browser streaming. | **PASS** |
| **Subtitle Styling & Timing** | `buildAssSubtitles()` creates `.ass` subtitles with honest word-level or segment-level timing. Never invents synthetic word timestamps. Sanitizes ASS tags to prevent injection. | **PASS** |
| **Storage Access & Isolation** | Downloads source video from `raw-videos`. Uploads rendered video to private bucket `rendered-clips` at `${userId}/${projectId}/${clipId}.mp4`, perfectly matching migration 0003 user-folder RLS. | **PASS** |
| **Atomic Result Commitment** | Calls `commit_render_job_results` RPC. Atomically sets `clips.storage_path`, `clips.status = 'exported'`, and `worker_jobs.status = 'completed'`. | **PASS** |
| **Temporary File & Orphan Cleanup** | Scratch directory created in `os.tmpdir()`. Cleaned up via `fs.rmSync(tempDir, { recursive: true, force: true })` in `finally`. If upload succeeded but commit was rejected by fencing, worker deletes the uploaded storage object to prevent orphans. | **PASS** |
| **Graceful Shutdown** | `setupGracefulShutdown()` captures `SIGINT` and `SIGTERM`. Aborts active child process and allows 1500ms before clean exit. | **PASS** |
| **Startup FFmpeg Verification** | Does not run an upfront check (e.g. `ffmpeg -version`) on boot; only catches failure when `spawn` emits an error. | **WARNING** |

---

## 5. Database & Queue RPC Compatibility

Comparison between worker implementations and live migration definitions:

| RPC Function Name | Migration Defined In | Worker Caller | Parameters Match? | Security & Search Path | Status |
|---|---|---|---|---|---|
| `claim_next_worker_job` | `0002` | `aiWorker.js` | `(p_worker_id text)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |
| `heartbeat_worker_job` | `0002` | `aiWorker.js` | `(p_job_id uuid, p_lease_token uuid, p_timeout_minutes int4)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |
| `recover_stale_worker_jobs` | `0002` | `aiWorker.js` | `(p_timeout_minutes int4)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |
| `commit_worker_job_results` | `0002` | `aiWorker.js` | `(p_job_id uuid, p_lease_token uuid, p_clips jsonb, p_result jsonb, p_timeout_minutes int4)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |
| `claim_next_render_job` | `0003` | `renderWorker.js` | `(p_worker_id text)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |
| `update_worker_job_progress` | `0003` | `renderWorker.js` | `(p_job_id uuid, p_lease_token uuid, p_progress int4)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |
| `commit_render_job_results` | `0003` | `renderWorker.js` | `(p_job_id uuid, p_lease_token uuid, p_clip_id uuid, p_storage_path text, p_result jsonb, p_timeout_minutes int4)` | `SECURITY DEFINER SET search_path = ''` | **PASS** |

*All 7 RPC functions grant `EXECUTE` strictly to `service_role` and revoke from `public`, `anon`, and `authenticated`.*

---

## 6. Environment & Dependency Readiness

### A. Environment Variable Availability Check (Read-Only)

| Variable | Required By | Found In `.env.staging` | Found In `.env` | Current Shell Status | Classification |
|---|---|---|---|---|---|
| `SUPABASE_URL` | Both workers | **PRESENT** (`ultzosgvyykxsxndblwk`) | **PRESENT** (`hknzwvvjiwblzkcdkruh`) | NOT SET | **PASS** (in `.env.staging`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Both workers | **PRESENT** (Non-empty) | NOT FOUND | NOT SET | **PASS** (in `.env.staging`) |
| `GEMINI_API_KEY` | AI Worker | **PRESENT** (Non-empty) | NOT FOUND | NOT SET | **PASS** (in `.env.staging`) |
| `FFmpeg Executable` | Render Worker | System PATH (`v61.20.100`, mingw64) | System PATH | Available | **PASS** |

### B. Environment Loading Hazard & Operational Blocker (BLOCKER B-01)
* **Hazard:** Both workers load environment files with candidate order:
  ```js
  const candidateEnvFiles = [
    process.env.ENV_FILE,
    process.env.NODE_ENV ? `.env.${process.env.NODE_ENV}` : null,
    '.env',
  ].filter(Boolean);
  ```
* If executed with plain `node server/aiWorker.js --poll`, the worker falls back to `.env`.
* `.env` contains `VITE_SUPABASE_URL=https://hknzwvvjiwblzkcdkruh.supabase.co` (**PRODUCTION**)!
* **Mitigation / Guard:** When launching workers for staging, the command must explicitly provide `ENV_FILE=.env.staging` or `NODE_ENV=staging`:
  ```powershell
  # Safe launch commands for staging:
  $env:ENV_FILE=".env.staging"; node server/aiWorker.js --poll
  $env:ENV_FILE=".env.staging"; node server/renderWorker.js --poll
  ```

### C. System Runtime & Dependencies
* **Node.js Version:** `v18.20.5` (**WARNING:** Supabase JS SDK emits a deprecation notice recommending Node >= 20, but runs without error).
* **FFmpeg Capabilities:** Verified with `--enable-libass` (for subtitle burning) and `--enable-libx264` (for H.264 video compression).
* **Windows Compatibility:** Paths for ASS subtitles are converted using `.replace(/\\/g, '/')`. Temporary directories use standard `os.tmpdir()`. Spawn uses direct argument arrays without cmd.exe shell escaping.

---

## 7. Test Results & Static Verification

* **Unit & Integration Tests:** `npm test` executed via Vitest.
  * **Result:** **71 passed (9 test files) in 6.46s**.
  * `tests/renderIntegration.test.ts` passed (including real synthetic FFmpeg video trimming, 9:16 vertical crop, and ASS subtitle burning).
  * `tests/pipelineIntegration.test.ts` passed.
  * `tests/workerRecovery.test.ts` passed.
  * `tests/sqlValidation.test.ts` passed.
* **TypeScript Static Typecheck:** `npx tsc --noEmit` exited with code `0` and zero errors.

---

## 8. Summary of Findings & Classifications

### BLOCKERS (Must be addressed before/during launch):
* **[B-01] Environment Isolation Guard:** Plain worker execution defaults to `.env` (pointing to production `hknzwvvjiwblzkcdkruh`). All worker launch commands for Phase C must explicitly set `ENV_FILE=.env.staging` (or add safe staging npm scripts to `package.json`).

### WARNINGS (Observations / Non-blocking technical debt):
* **[W-01] Multimodal Video Upload vs Prompt Metadata:** `server/aiWorker.js` discovers moments based on video premise, metadata, and duration rather than uploading raw video frames to Gemini Files API.
* **[W-02] AI Worker Missing Signal Handlers:** `server/aiWorker.js` lacks `SIGINT`/`SIGTERM` graceful shutdown listeners. (Recommend backporting `setupGracefulShutdown` from `renderWorker.js`).
* **[W-03] Node.js 18 Deprecation Warning:** Runtime is `v18.20.5`. `@supabase/supabase-js` suggests upgrading to Node >= 20 in future milestones.
* **[W-04] Missing Dedicated Worker Scripts in `package.json`:** No npm scripts currently exist for `npm run worker:ai:staging` or `npm run worker:render:staging`.

### PASSES:
* **[P-01]** All 7 PostgreSQL queue RPCs match worker code parameters, return types, and transaction semantics 100%.
* **[P-02]** Distributed fencing via UUID lease tokens prevents stale/expired workers from overwriting results.
* **[P-03]** Real-time cancellation via `AbortController` terminates in-flight requests and FFmpeg processes immediately upon lease revocation.
* **[P-04]** Real FFmpeg binary is installed and verified capable of ASS subtitle burning and H.264 encoding.
* **[P-05]** Storage isolation adheres to folder-scoped RLS policies on private `rendered-clips` bucket.
* **[P-06]** Test suite passes 100% (71/71 tests).

---

## 9. Recommended Controlled Staging Integration-Test Sequence (Phase C)

When the project owner authorizes Phase C, execute the following controlled sequential smoke test:

1. **Step 1: Environment Assertion Guard**
   * Launch a pre-flight probe ensuring the process loads `ENV_FILE=.env.staging` and explicitly asserts `SUPABASE_URL` contains `ultzosgvyykxsxndblwk` and NOT `hknzwvvjiwblzkcdkruh`.
2. **Step 2: AI Moment Detection Single-Job Smoke Test**
   * Insert a test project record in `clipforge-staging` with mock video metadata.
   * Trigger Edge Function `process-video-ai` to enqueue an `ai_analysis` job into `worker_jobs`.
   * Execute `aiWorker.js` in manual single-job mode:
     ```powershell
     $env:ENV_FILE=".env.staging"; node server/aiWorker.js <projectId>
     ```
   * Verify progress transitions (10% -> 30% -> 60% -> 85% -> 100%), project transition to `ready_for_review`, and generated clips in `public.clips`.
3. **Step 3: FFmpeg Rendering Single-Job Smoke Test**
   * Trigger Edge Function `render-clip` for one of the generated clips to enqueue an `ffmpeg_render` job.
   * Execute `renderWorker.js` in manual single-job mode:
     ```powershell
     $env:ENV_FILE=".env.staging"; node server/renderWorker.js <jobId>
     ```
   * Verify source download, ASS burning, MP4 rendering, upload to `rendered-clips` bucket, and clip status transition to `exported`.
4. **Step 4: Continuous Polling Daemon & Graceful Shutdown Test**
   * Run `renderWorker.js --poll` and test `SIGINT` (Ctrl+C) to verify clean termination without orphaned locks.

---

## 10. Audit Conclusion

**READ-ONLY AUDIT COMPLETE.**

Both worker daemons are architecturally sound, thoroughly tested, and compatible with the live staging database. Addressing the environment loading guard (ensuring `ENV_FILE=.env.staging` is explicitly supplied) will guarantee 100% production isolation during Phase C.

**No workers were launched. No database changes were made. Awaiting user authorization for Phase C.**
