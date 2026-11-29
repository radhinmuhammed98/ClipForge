# CLIPFORGE — PHASE D: COMPREHENSIVE RELIABILITY, SECURITY & PRODUCTION READINESS REPORT

**Assessment Date:** 2026-11-28  
**Environment Boundary:** Verified locally and against staging evidence (`ultzosgvyykxsxndblwk`). **Production (`hknzwvvjiwblzkcdkruh`) remained 100% isolated, untouched, and unqueried.**  
**Readiness Classification:** **2. Ready after a few specific fixes** (requires applying Phase D-hardened Edge Functions/migrations, configuring production worker runtime Node >= 20, setting `ALLOWED_ORIGIN` CORS, provisioning monitoring, and enforcing usage/upload quotas aligned with hosting plan).

---

## 1. Executive Summary

Across Phase D, ClipForge underwent a security, worker reliability, video-processing edge-case, frontend UX, performance/cost, and operational audit. Live source inspection uncovered multiple subtle vulnerabilities and edge-case risks (cross-tenant arbitrary `storage_path` execution in service-role workers and Edge Functions, SSRF vectors on `source_url`, full-file RAM buffering in `renderWorker.js`, orphaned rendered MP4s on deletion, missing remote Gemini file tracking if polling aborted, and stale demo fallback when session expired).

All identified local code defects were fixed cleanly and verified via an expanded **111-test** Vitest suite (`12` test files passing), `npx tsc --noEmit` (`0`), and `npm run build` (`0`).

---

## 2. Current Architecture

- **Frontend:** React 18 + TypeScript + Vite SPA ([src/App.tsx](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/App.tsx)), styled UI components, hash-synced routing (`#/...`), live **Logs** telemetry modal ([src/utils/actionLogger.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/utils/actionLogger.ts)), and Supabase Auth session provider ([src/contexts/AuthContext.tsx](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/contexts/AuthContext.tsx)).
- **Backend Admission:** Supabase Edge Functions ([supabase/functions/process-video-ai/index.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/process-video-ai/index.ts), [supabase/functions/render-clip/index.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/render-clip/index.ts)) validating JWTs, UUIDs, ownership, and folder isolation before enqueuing jobs into `public.worker_jobs`.
- **Database & Storage:** PostgreSQL 17 with RLS across `profiles`, `projects`, `clips`, `worker_jobs`; 7 `SECURITY DEFINER SET search_path = ''` queue RPCs restricted to `service_role`; private buckets `raw-videos` and `rendered-clips` with user-folder RLS policies.
- **Background Workers:** Isolated Node.js daemons guarded by [server/workerEnv.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/workerEnv.js) and launched for staging via [server/runStagingWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/runStagingWorker.js):
  - **AI Worker** ([server/aiWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiWorker.js) + [server/aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js)): probes source duration with `ffprobe`, ingests real video/audio or proxy media via Gemini Files API, validates non-overlapping moments, commits atomically via `commit_worker_job_results()`.
  - **Render Worker** ([server/renderWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js)): streams source video (or downloads bounded YouTube segments via `yt-dlp`), generates styled `.ass` subtitles, transcodes via `ffmpeg` (`libx264` + `aac` + `+faststart`), uploads MP4s to `rendered-clips`, and commits via `commit_render_job_results()`.

---

## 3. Security Findings

| Check / Threat Vector | Findings & Controls | Source References | Classification |
|---|---|---|---|
| **Authentication & Session Handling** | Supabase Auth session fetched cleanly outside `onAuthStateChange` lock; signed-out/expired state clears profile and returns empty arrays (`[]`) instead of fake demo projects/clips. | [AuthContext.tsx](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/contexts/AuthContext.tsx), [projectService.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/services/projectService.ts) | **PASS** |
| **Authorization & IDOR Protection** | RLS enforces `auth.uid() = user_id` (plus parent-project ownership in migration `0001`). Edge Functions check `auth.getUser(token)` and `.eq('user_id', user.id)`. Client writes to `worker_jobs` and direct inserts to `clips` revoked in migration `0002`. | [20261122000001](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/migrations/20261122000001_fix_cross_user_project_ownership.sql), [process-video-ai](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/process-video-ai/index.ts), [render-clip](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/render-clip/index.ts) | **PASS** |
| **Arbitrary `storage_path` IDOR (`service_role` bypass risk)** | **Fixed in Phase D:** Added `assertUserScopedStoragePath()` in workers and `isUserOwnedStoragePath()` (`403`) in both Edge Functions so users cannot point a project at `${victimId}/...` or `../` paths. Local Edge Functions updated; require deploy before staging/prod use. | [workerEnv.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/workerEnv.js), [aiWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiWorker.js), [renderWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js) | **WARNING** *(Edge Functions need deploy)* |
| **SSRF on External Video URLs** | **Fixed in Phase D:** Added `assertSafeExternalMediaUrl()` in workers and tightened `validateVideoUrl()` to require HTTPS and reject `localhost`, `127.0.0.1`, `169.254.*`, RFC1918 IPs, `::1`, `.internal`/`.local`, and embedded credentials. | [workerEnv.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/workerEnv.js), [validation.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/services/validation.ts) | **PASS** |
| **Signed URL Scope & Secret Exposure** | Workers create short-lived (`3600s`) signed URLs server-side and never log URLs or keys (`redactSensitiveText()`). `VITE_GEMINI_API_KEY` removed from `.env.staging`. | [workerEnv.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/workerEnv.js), [MyClipsPage.tsx](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/pages/MyClipsPage.tsx) | **PASS** |
| **CORS Origin Wildcard (`'*'`)** | Updated local Edge Functions to read `Deno.env.get('ALLOWED_ORIGIN') || '*'`. Default remains `'*'` until `ALLOWED_ORIGIN` secret is set and redeployed. | [process-video-ai](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/process-video-ai/index.ts), [render-clip](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/render-clip/index.ts) | **WARNING** |
| **Error Leakage in Edge Functions** | Updated 500 handlers locally to log details via `console.error` while returning generic server error strings. Needs deploy. | [process-video-ai](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/process-video-ai/index.ts), [render-clip](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/render-clip/index.ts) | **WARNING** |
| **Usage / Subscription Rate Limiting** | Active duplicate-job guards exist per project/clip, but there is **no global per-user daily job quota or subscription tier check** against abuse/cost amplification once public registrations open. | [process-video-ai](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/process-video-ai/index.ts), [render-clip](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/functions/render-clip/index.ts) | **WARNING** |

---

## 4. Worker Reliability Findings

| Reliability Control | Findings & Behavior | References | Classification |
|---|---|---|---|
| **Lease Recovery & UUID Fencing** | `claim_next_worker_job` / `claim_next_render_job` use `FOR UPDATE SKIP LOCKED` + UUID `lease_token`. Expired leases (`> 15 min`) rejected by `commit_*` RPCs and reclaimed by `recover_stale_worker_jobs()`. | [0002](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/migrations/20261122000002_add_m03_ai_columns.sql), [0003](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/migrations/20261122000003_add_m04_rendering.sql) | **PASS** |
| **Single-Job Fencing & Concurrency** | `claimSpecificWorkerJob()` prevents two nodes claiming the same manual job (`status === 'processing'` throws) and rejects duplicate execution of completed render jobs. | [workerEnv.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/workerEnv.js) | **PASS** |
| **Bounded Retry & Permanent Error Fail-Fast** | **Fixed in Phase D:** `classifyWorkerError()` distinguishes transient failures (`429`/`503`/timeouts -> retry up to `MAX_ATTEMPTS = 3`) from permanent validation/media/security errors (fail immediately to `'failed'`). `renderWorker` sets `clips.status = 'failed'` on terminal failure. | [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js), [aiWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiWorker.js), [renderWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js) | **PASS** |
| **Graceful Shutdown & Temp/Gemini Cleanup** | `SIGINT`/`SIGTERM` aborts in-flight work (`AbortController`), releases owned lease via `releaseJobOnGracefulShutdown()`, deletes temp directories, and tracks Gemini file URI immediately via `onFileCreated` callback so aborted/failed polling still cleans remote Gemini assets. | [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js), [workerEnv.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/workerEnv.js) | **PASS** |
| **Heartbeat Progress Accuracy** | Fixed `renderWorker.js` heartbeat overwriting progress back to `20%` by maintaining mutable `currentProgress`. | [renderWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js) | **PASS** |

---

## 5. Video-Processing Findings

| Media Scenario | Behavior Verified | References | Classification |
|---|---|---|---|
| **Normal Spoken MP4 (`<= 45 MB`)** | Direct multimodal `video/mp4` Gemini Files API ingestion + real FFmpeg 9:16 crop + `.ass` caption burn (also proven on live staging `47.07s` video). | [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js), [renderWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js) | **PASS** |
| **Silent MP4 (No Audio Stream)** | Uploaded silent MP4 uses `direct_video` (`<= 45 MB`) or `transcode_video_proxy`; FFmpeg renders valid `1080x1920` captioned MP4 cleanly without failing on missing audio (verified with real `ffmpeg`). | [phaseDSecurityReliability.test.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/tests/phaseDSecurityReliability.test.ts) | **PASS** |
| **Odd / Ultrawide Aspect Ratios (`9:16`, `1:1`, `16:9`, `21:9`)** | Even-output scaling (`1080x1920`, `1080x1080`, `1920x1080`) + blur padding tested with real `ffmpeg` cleanly. | [renderWorker.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/renderWorker.js), [phaseDSecurityReliability.test.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/tests/phaseDSecurityReliability.test.ts) | **PASS** |
| **Corrupt / Streamless / `< 3s` Media** | `selectGeminiMediaStrategy()`, `prepareUploadedMediaForGemini()`, and `ffmpeg` reject streamless/empty/`<3s`/corrupt inputs explicitly as non-retryable failures. | [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js), [phaseDSecurityReliability.test.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/tests/phaseDSecurityReliability.test.ts) | **PASS** |
| **Long / Oversized Videos (`> 45 MB`)** | Extracts `48 kbps` mono MP3 (`<= 1800s` per window) via `ffmpeg`; download capped at `500 MB` in `aiMediaPipeline.js`. Videos `> 30 min` analyze the first `30 min` window (multi-chunk AI merging deferred). | [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js) | **WARNING** |
| **Timestamp Accuracy & Overlaps** | `ffprobe` updates `projects.source_duration_seconds`; `validateAndCleanClips()` clamps `end_time`, enforces non-overlapping clips, scales `<12s` ultra-short bounds safely (`>=3s`). | [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js) | **PASS** |

---

## 6. Frontend Findings

- **Session Expiry / Refresh Safety:** Configured signed-out states no longer leak demo `INITIAL_PROJECTS` / `INITIAL_CLIPS`; `App.tsx` now persists route selection across browser reloads via `window.location.hash` (`#/projects`, `#/my-clips`, etc.). (**PASS**)
- **Mobile Layout & Actions:** [AppLayout.tsx](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/components/layout/AppLayout.tsx) + [MobileNav.tsx](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/components/layout/MobileNav.tsx) provide drawer navigation below `lg`. All primary workflow buttons (Auth, Upload, AI Discovery, Trim/Save, Render, Video Preview, Blob MP4 Download, Delete, Logs Drawer) map to real Supabase/Edge Function calls when signed in. (**PASS**)
- **Storage Cleanup on Delete:** `ProjectService.deleteProject()` and `deleteClip()` now clean up associated `rendered-clips` MP4 objects alongside `raw-videos` files. (**PASS**)
- **Upload Limit Copy vs Free-Tier Bucket Cap:** UI upload selector allows up to `2 GB` (matching `initial_schema.sql` migration `file_size_limit`), while Supabase Free Tier caps objects at `50 MB` and `aiMediaPipeline.js` caps AI download at `500 MB`. Align plan limits before public launch. (**WARNING**)
- **Vite Main Bundle Size:** `dist/assets/index-*.js` is `503.06 kB` (`> 500 kB` Vite chunk warning). Code-splitting routes with `React.lazy` is optional optimization later. (**WARNING**)

---

## 7. Performance & Cost Considerations

- **Memory Footprint:** **Improved in Phase D** — `renderWorker.js` now streams downloads to disk via `downloadMediaToTempFile()` instead of buffering whole source videos via `Buffer.from(arrayBuffer())`. Still note `uploadFileToGeminiFilesApi()` reads the prepared upload file (`<= 45 MB` video or `~10.8 MB` 30-min MP3) into a `Buffer` for resumable upload, and `renderWorker` reads only the trimmed rendered short MP4 into `Buffer` for upload — well within a `512 MB–1 GB` container RAM envelope for single-concurrency workers.
- **Disk Usage:** `tempDir` in `os.tmpdir()` holds temporary source + output files for one active job (`<= 500 MB` AI cap, `<= 2 GB` render cap) and cleans up inside `finally`. Allocate at least **5–10 GB** ephemeral `/tmp` disk per worker container if running concurrent renders.
- **CPU / Concurrency:** FFmpeg `libx264` (`-preset fast`) encoding is CPU-bound (~0.5–1.5x real-time per stream). Run **1 concurrent render per 2 vCPUs** (`concurrent jobs = 1` per process currently).
- **Gemini Files API / Token Costs:** Unverified exact live billing totals (depends on Google AI Studio/Vertex tier); files up to `45 MB` MP4 (`<= ~15-30 min` compressed MP3 for larger videos) keep input size bounded, and `deleteGeminiFile()` cleans remote storage immediately after inference.
- **URL Expiry & DB Queries:** Signed URLs expire in `3600s` (1 hour); frontend polls every `2s` (active clip/AI modal) or `5s` (background dashboard) ONLY while active queued/processing jobs exist.

---

## 8. Automated Test Results

Run executed **after final code edit** (`task-4845`):

- **`npm test` (`vitest run`):** **PASS — 12 test files passed, 111 tests passed, 0 failed, 0 skipped** (`24.56s`):
  - `tests/pipelineIntegration.test.ts` — 5 passed
  - `tests/sqlValidation.test.ts` — 12 passed
  - `tests/renderIntegration.test.ts` — 9 passed (includes real synthetic FFmpeg render)
  - `tests/workerHardening.test.ts` — 17 passed
  - `tests/aiMediaPipeline.test.ts` — 10 passed
  - `tests/securityPermissions.test.ts` — 15 passed
  - `tests/renderService.test.ts` — 10 passed
  - `tests/clipValidation.test.ts` — 5 passed
  - `tests/workerRecovery.test.ts` — 7 passed
  - `tests/momentDetectionService.test.ts` — 4 passed
  - `tests/transcriptionService.test.ts` — 4 passed
  - `tests/phaseDSecurityReliability.test.ts` — 13 passed (storage IDOR, SSRF, Edge Function security contracts, redaction/logging, permanent vs transient retry classification, Gemini cleanup callback, upload/session-expiry safety, real FFmpeg silent + ultrawide + corrupt media cases)
- **`npx tsc --noEmit`:** **PASS** (exit code `0`)
- **`npm run build`:** **PASS** (`1696 modules transformed`, exit code `0`)

---

## 9. Fixed Defects (Summary)

1. Cross-tenant `storage_path` traversal/IDOR risk blocked via `assertUserScopedStoragePath()` in both workers and `isUserOwnedStoragePath()` in both Edge Functions.
2. External media `source_url` SSRF risk blocked via `assertSafeExternalMediaUrl()` in workers and HTTPS/public-host enforcement in [validation.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/services/validation.ts).
3. `renderWorker.js` source download switched from full-RAM `arrayBuffer()` buffering to disk streaming via `downloadMediaToTempFile()`, and terminal render failure now marks `clips.status = 'failed'`.
4. `uploadFileToGeminiFilesApi()` now registers `fileInfo.name` via `onFileCreated` immediately after upload finalize so poll failures/timeouts/aborts cannot leak Gemini Files API objects.
5. `classifyWorkerError()` stops useless retries on corrupt/streamless/unauthorized jobs; `logWorkerEvent()` + `redactSensitiveText()` sanitize secrets from logs.
6. `ProjectService.getProjects()`/`getClips()` no longer return fake demo data on expired/signed-out sessions when Supabase is configured; `deleteProject()`/`deleteClip()` remove `rendered-clips` files cleanly; `App.tsx` preserves route across page reload via `window.location.hash`.

---

## 10. Remaining Technical Debt

- Multi-chunk Gemini audio/video analysis for long videos exceeding `30 minutes` (`1800s` cap in [aiMediaPipeline.js](file:///c:/Users/Ismail%20KV/Desktop/Clipper/server/aiMediaPipeline.js)).
- Per-user rate limiting / quota table on Edge Function dispatchers before opening public registration.
- Legacy test/offline fallback modules ([src/services/api.ts](file:///c:/Users/Ismail%20KV/Desktop/Clipper/src/services/api.ts), offline demo constants in `AuthContext`/`projectService`) and Vite route code-splitting (`503.06 kB` bundle).
- Host Node.js upgrade from `v18.20.5` to **Node >= 20 LTS** on production containers.

---

## 11. Required Production Infrastructure

- **Frontend:** Static SPA hosting (Vercel / Cloudflare Pages / Netlify) running `npm run build` with production `VITE_SUPABASE_URL` & `VITE_SUPABASE_ANON_KEY`.
- **Database, Auth & Storage:** Supabase Pro+ recommended if allowing >50 MB uploads (for up to `500 MB` AI limit / `2 GB` bucket ceiling). Apply migrations `0000`–`0003` and deploy `process-video-ai` + `render-clip` with `ALLOWED_ORIGIN`.
- **Worker Compute:** Separate stateless container(s) (Railway, Fly.io, Render, or ECS) built on **Node.js 20 LTS** with **`ffmpeg` (`libx264` + `libass`)**, **`ffprobe`**, **`yt-dlp`**, `>= 2 vCPU`, `>= 1–2 GB RAM`, and `>= 10 GB` ephemeral `/tmp` disk per worker instance.

---

## 12. Production Deployment Checklist

1. Verify CI runs `npm test && npx tsc --noEmit && npm run build` cleanly on release branch.
2. Configure production Supabase project (`hknzwvvjiwblzkcdkruh`) when authorized:
   - Apply migrations `20261122000000` through `20261122000003` via Supabase CLI (`supabase db push`) and run [supabase/tests](file:///c:/Users/Ismail%20KV/Desktop/Clipper/supabase/tests) verification.
   - Set Edge Function secret `ALLOWED_ORIGIN=https://<production-domain>` and deploy both Edge Functions (`process-video-ai`, `render-clip`).
   - Verify Auth email confirmation/site URL settings and bucket size caps (`raw-videos`, `rendered-clips`).
3. Provision worker containers (`Node >= 20` + `ffmpeg` + `yt-dlp`) using a **explicit production launcher/env guard** requiring `hknzwvvjiwblzkcdkruh` (`allowDefaultFallback: false`, **never** sharing staging worker configs). *(Note: current `runStagingWorker.js` intentionally hardcodes staging ref `ultzosgvyykxsxndblwk` and blocks production!)*
4. Deploy frontend SPA with production public keys only (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` — zero service-role or Gemini keys).
5. Run one controlled smoke test with a short MP4 (`upload -> AI -> render -> preview -> blob download`).

---

## 13. Backup & Rollback Strategy

- **Database:** Enable Supabase automated daily PostgreSQL backups + Point-in-Time Recovery (PITR) prior to production traffic; capture schema snapshot before applying migrations. Migrations `0000`–`0003` are additive/non-destructive.
- **Edge Functions & Frontend:** Keep previous static build artifact and previous Edge Function version ready to redeploy via Supabase CLI/host rollback.
- **Workers & Queue Recovery:** Deploy stateless worker images via immutable version tags so rolling back container image restores previous worker code cleanly without losing `worker_jobs` rows (any interrupted `'processing'` job automatically recovers within 15 minutes via `recover_stale_worker_jobs(15)`, or immediately via SQL: `SELECT public.recover_stale_worker_jobs(15);`).

---

## 14. Monitoring & Operator Runbook

Operators must monitor (log sink / alerting webhook / Supabase dashboard):
- Structured worker JSON events (`logWorkerEvent`) filtered for `level: "error"` and events `job_failed`, tracking `jobId`, `projectId`, `retryable`, `reason`, and `durationMs`.
- Stuck jobs in `public.worker_jobs`: query `status = 'processing'` with `COALESCE(last_heartbeat_at, started_at) < now() - interval '15 minutes'`, or queue backlog `COUNT(*) WHERE status = 'pending'`.
- Failed terminal jobs: query `public.worker_jobs WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20` and inspect redacted `error_message`; requeue manually ONLY if root transient outage (e.g., Gemini outage) is resolved.
- Edge Function HTTP `403`/`500` spikes and storage bucket utilization (`raw-videos`, `rendered-clips`).

---

## 15. Remaining Blockers Before Production Traffic

| Item | Type | Required Action |
|---|---|---|
| Phase D Edge Function updates (`isUserOwnedStoragePath`, `ALLOWED_ORIGIN`, safe 500s) not yet deployed | **WARNING** | Deploy updated Edge Functions to staging (for re-test) and to production when authorized. |
| Production DB migrations `0000`–`0003`, production Edge Functions, and production worker launcher not yet provisioned | **BLOCKER (Operational / Intentional Isolation)** | Apply migrations & configure production worker launcher requiring `hknzwvvjiwblzkcdkruh` once production rollout is explicitly authorized. |
| No global per-user AI/render rate limiting or usage quota enforcement | **WARNING** | Add per-user daily job quota or subscription check before public launch. |
| Host Node runtime `v18.20.5` | **WARNING** | Use Node 20+ LTS on production containers. |
| **Summary Classification Verdict** | **Option 2** | **Ready after a few specific fixes** (deploy Phase D Edge Functions + set `ALLOWED_ORIGIN`, add per-user job quota if public, upgrade host to Node 20+, and provision production DB/worker hosting under explicit authorization). |
