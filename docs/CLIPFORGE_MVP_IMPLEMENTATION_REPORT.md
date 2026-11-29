# ClipForge MVP Implementation Report

**Target Environment:** Staging (`clipforge-staging`, project ref `ultzosgvyykxsxndblwk`)  
**Production Safety:** Production project (`hknzwvvjiwblzkcdkruh`) untouched and strictly blocked by `server/workerEnv.js`.  
**Report Date:** 2026-11-28

---

## 1. Executive Summary & MVP Readiness Verdict

ClipForge has been brought to an end-to-end working MVP codebase for staging verification:

- Users can register/sign in via Supabase Auth, upload a source video to private `raw-videos` storage or link a YouTube URL, track AI moment discovery progress, review/trim/edit generated hooks, trigger FFmpeg vertical/square/landscape clip rendering with ASS burned-in subtitles, preview outputs, and download MP4 exports from private `rendered-clips` storage.
- The critical gap identified during the mission audit—where `server/aiWorker.js` generated signed URLs for uploaded `raw-videos` files without sending the media to Gemini—is now closed via `server/aiMediaPipeline.js` and its integration into `server/aiWorker.js`.
- Per mission boundaries, no remote schema changes, Edge Function deployments, production access, or persistent uncontrolled worker launches remain active. Code changes are verified locally by the full Vitest suite (`94/94` passing across `11` test files), TypeScript (`npx tsc --noEmit`), and Vite build (`npm run build`), leaving the system ready for an authorized controlled staging video-processing test.

---

## 2. Production Isolation & Worker Environment Safety

- **Shared Fail-Closed Guard:** `server/workerEnv.js` and `server/runStagingWorker.js` enforce strict environment isolation before any Supabase client or Gemini call runs:
  - Explicitly requires the staging project ref `ultzosgvyykxsxndblwk`.
  - Rejects `hknzwvvjiwblzkcdkruh` (production), unknown project refs, missing URLs, or implicit `.env` fallback (`allowDefaultFallback: false`).
  - Applies across both single-job CLI invocations and `--poll` worker daemons without printing secrets.
- **Automated Verification:** Tested directly by `tests/workerHardening.test.ts` (13 tests passing).

---

## 3. Real AI Video & Audio Understanding Pipeline

Implemented in `server/aiMediaPipeline.js` and wired into `server/aiWorker.js`:

1. **Uploaded Storage Video Handling (`raw-videos`):**
   - `aiWorker.js` generates a short-lived signed URL for `project.storage_path` (never logged) and calls `prepareUploadedMediaForGemini()`.
   - Downloads media to `os.tmpdir()` via `downloadMediaToTempFile()` with a 500 MB safety ceiling (`MAX_SOURCE_DOWNLOAD_BYTES`) and `AbortSignal` support.
   - Probes exact media duration and stream layout (`hasVideo`, `hasAudio`) using `ffprobe` (`probeMediaInfo()`) and persists real `source_duration_seconds` to `public.projects`.
   - Selects optimal Gemini Files API ingestion via `selectGeminiMediaStrategy()`:
     - **`direct_video` / `direct_audio`**: Uploads source video/audio directly when `<= 45 MB` (`DIRECT_VIDEO_MAX_BYTES`) so Gemini inspects visual frames and audio natively.
     - **`extract_audio`**: Extracts mono `48 kbps` / `16 kHz` MP3 (capped at `1800s` per window via `MAX_AUDIO_ANALYSIS_SECONDS`) via FFmpeg for larger videos containing audio.
     - **`transcode_video_proxy`**: Generates a lightweight `640px`-wide `1 fps` H.264 MP4 visual proxy for oversized silent videos.
     - **Explicit Failure:** Rejects empty or streamless files rather than falling back to metadata-only title guessing for uploaded storage files.
2. **YouTube URL Handling (`external-url://`):**
   - Fetches real duration, title, and thumbnail via `yt-dlp --dump-single-json`, downloads a bounded MP3 slice (`yt-dlp --download-sections *0-240`), and uploads it to Gemini Files API via `uploadFileToGeminiFilesApi()`.
3. **Gemini Files API Lifecycle & Inference:**
   - Resumable upload (`X-Goog-Upload-Protocol: resumable`), `PROCESSING` -> `ACTIVE` polling (`uploadFileToGeminiFilesApi()`), and guaranteed cleanup of both remote Gemini files (`deleteGeminiFile()` in `finally`) and local temp files (`cleanupLocalFiles()`).
   - Multi-model failover across configured model candidates (`DEFAULT_MODEL`, `gemini-3.5-flash-lite`, `gemini-3.5-flash`, `gemini-flash-lite-latest`, `gemini-3.1-flash-lite`) with `Promise.race` timeouts and HTTP `429`/`503` backoff.
   - Records real `model`, `analyzed_media`, `media_mode`, and `media_mime_type` in each clip's `analysis_metadata` and worker `result`.
4. **Moment Validation & Anti-Overlap:**
   - `validateAndCleanClips()` bounds `start_time`/`end_time` to `source_duration_seconds`, rejects `< 10s` or invalid segments, prevents overlapping clips (zero overlap tolerance, retaining highest `virality_score`), and sorts chronologically.

---

## 4. Video Rendering & Burned-In Captions Pipeline

Handled by `server/renderWorker.js`:

- Downloads source media from private `raw-videos` storage or bounded YouTube segments (`yt-dlp --download-sections`), probes real source duration with `ffprobe` to clamp timestamps, generates styled ASS subtitle files via `buildAssSubtitles()`, builds aspect-ratio filtergraphs (`9:16`, `1:1`, `16:9`) via `buildFFmpegFilterGraph()`, trims/burns subtitles via `buildFFmpegArgs()` and `ffmpeg`, validates non-empty output (`>= 1000` bytes), uploads MP4 files to private `rendered-clips` storage, and updates clip export metadata.
- Verified with real FFmpeg synthetic video execution in `tests/renderIntegration.test.ts` and static contract checks in `tests/renderService.test.ts`.

---

## 5. Frontend Product Flow & Observability

Key frontend improvements verified across the React/TypeScript application:

- **Authentication (`src/contexts/AuthContext.tsx`):** Resolved `GoTrueClient` `navigator.locks` deadlock by moving profile queries out of `onAuthStateChange` into a `useEffect` keyed by user ID/email.
- **Project Creation (`src/pages/NewProjectPage.tsx`):** Supports direct `raw-videos` file upload and YouTube URL submission with automatic AI analysis dispatch when signed in.
- **Projects & Progress (`src/pages/ProjectsPage.tsx`):** Real-time polling (`getProjectAIProgress()`), failure surfacing without silent demo fallback when authenticated, clean modal resets, and source video preview (`getRawVideoPreviewUrl()`).
- **Clip Review, Trim & Export (`src/pages/MyClipsPage.tsx`):** Project-scoped clip filtering, hook/timestamp editing (`updateClip()`, `deleteClip()`), render trigger, rendered clip preview, and MP4 download.
- **Status Copy & Live Diagnostics (`src/components/dashboard/PipelineStatusBanner.tsx`, `src/utils/actionLogger.ts`, `src/components/layout/Header.tsx`):** Updated banner messaging to reflect active AI + FFmpeg pipeline capabilities and exposed the in-app Activity & Pipeline Logs drawer (`Logs` button).

---

## 6. Database, Queue, Storage & Security Architecture

- Preserved the schema (`public.projects`, `public.clips`, `public.worker_jobs`), private storage buckets (`raw-videos`, `rendered-clips`), RLS isolation, and worker lease/fencing RPCs (`claim_next_worker_job`, `heartbeat_worker_job`, `recover_stale_worker_jobs`, `commit_worker_job_results`).
- `server/aiWorker.js` and `server/renderWorker.js` maintain periodic heartbeats, cancel in-flight requests via `AbortController` upon lease revocation, and commit AI clips atomically via `commit_worker_job_results`.
- Browser client (`src/services/projectService.ts`) performs no direct writes to `public.worker_jobs`, enforced by `tests/securityPermissions.test.ts`.

---

## 7. Supabase Edge Functions Status

- Existing deployed staging functions: `process-video-ai` and `render-clip` (verified ACTIVE in prior Phase B deployment report `docs/PHASE_B_EDGE_FUNCTIONS_DEPLOYMENT_REPORT.md`).
- Local workspace fix in `supabase/functions/process-video-ai/index.ts` (`.order('created_at', { ascending: false }).limit(1).maybeSingle()`) remains local-only because remote Edge Function deployment was explicitly out of scope for this mission. Deploy to staging before live testing if that multi-job lookup fix is needed remotely.

---

## 8. Automated Test Verification

Executed `npm test` (`vitest run`) after final code edits:

- **Result:** **11 test files passed, 94 tests passed, 0 failed, 0 skipped.**
  - `tests/aiMediaPipeline.test.ts` — 10 tests (MIME inference, strategy selection including corrupt streamless rejection, temp download + `ffprobe` probing, resumable Gemini Files API upload/poll/`FAILED` handling/delete, non-overlapping clip validation, `aiWorker.js` integration contract)
  - `tests/sqlValidation.test.ts` — 12 tests
  - `tests/workerHardening.test.ts` — 13 tests
  - `tests/pipelineIntegration.test.ts` — 5 tests
  - `tests/securityPermissions.test.ts` — 15 tests
  - `tests/renderService.test.ts` — 10 tests
  - `tests/renderIntegration.test.ts` — 9 tests (includes real `ffmpeg` clip trim + 9:16 crop + ASS subtitle burn test)
  - `tests/clipValidation.test.ts` — 5 tests
  - `tests/workerRecovery.test.ts` — 7 tests
  - `tests/momentDetectionService.test.ts` — 4 tests
  - `tests/transcriptionService.test.ts` — 4 tests

---

## 9. TypeScript & Build Verification

Executed after final edits:

- `npx tsc --noEmit` — passed with exit code `0`.
- `npm run build` (`tsc && vite build`) — passed with exit code `0` (`1696 modules transformed`, bundle written cleanly to `dist/`).

---

## 10. Verification Boundaries (Verified vs Awaiting Live Staging Run)

| Capability | Verification Evidence | Live Staging Status |
|---|---|---|
| Production isolation & worker guards | Automated unit tests (`tests/workerHardening.test.ts`) + static checks | Verified |
| Uploaded video download, `ffprobe` & Gemini Files API upload/cleanup | Mocked unit/integration tests (`tests/aiMediaPipeline.test.ts`) | **Implemented; awaiting controlled live staging upload test** |
| Real FFmpeg clip cut, 9:16 framing & ASS subtitle burning | Real local `ffmpeg` execution (`tests/renderIntegration.test.ts`) + prior staging render log | Verified locally & prior staging job `2c61861c` |
| Edge Functions (`process-video-ai`, `render-clip`) | Phase B staging verification + local `index.ts` query refinement | Previously verified on staging; latest local `process-video-ai` diff not yet deployed |
| Full React SPA & TypeScript bundle | `npx tsc --noEmit` + `npm run build` | Verified |

---

## 11. Next Steps for Controlled Staging Validation

When ready to authorize the first controlled staging end-to-end test:

1. Deploy the updated `supabase/functions/process-video-ai/index.ts` to staging (`ultzosgvyykxsxndblwk`) if desired.
2. Start staging frontend (`npm run dev:staging`) and staging workers (`npm run worker:ai:staging`, `npm run worker:render:staging`) cleanly in separate terminals.
3. Upload one short test MP4 (e.g., 30–120s spoken clip) in the staging UI and confirm in worker logs that:
   - `prepareUploadedMediaForGemini` probes true duration via `ffprobe`,
   - `uploadFileToGeminiFilesApi` uploads real video/audio (`analyzed_media: true`),
   - AI clips reflect real spoken content, and FFmpeg render produces a downloadable captioned MP4 in `rendered-clips`.
