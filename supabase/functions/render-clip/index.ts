// Supabase Edge Function: render-clip
// Cloud dispatcher for asynchronous FFmpeg video clipping & caption burning
// with strict URL/path ownership verification and quota enforcement.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { buildCorsHeaders, handleCorsPreflight, isOriginAllowed } from '../_shared/cors.ts';
import {
  assertAllowedExternalVideoUrl,
  isUserOwnedUploadedPath,
  isValidExternalMarker,
  wakeCloudWorkersIfConfigured,
} from '../_shared/urlSecurity.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_RATIOS = new Set(['9:16', '1:1', '16:9']);
const ALLOWED_PRESETS = new Set(['hormozi', 'hyper_glow', 'minimalist', 'karaoke_pop']);
const ALLOWED_CROP_MODES = new Set(['center_crop', 'blur_padding']);

serve(async (req) => {
  const preflight = handleCorsPreflight(req, 'POST, OPTIONS');
  if (preflight) return preflight;

  const corsHeaders = buildCorsHeaders(req, 'POST, OPTIONS');
  const origin = req.headers.get('Origin');
  if (origin && !isOriginAllowed(origin)) {
    return new Response(JSON.stringify({ error: 'Forbidden CORS origin.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', 'Vary': 'Origin' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || Deno.env.get('SUPABASE_SECRET_KEY') || '';

    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(
        JSON.stringify({ error: 'Server misconfiguration.' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 1. Authenticate user from Bearer JWT
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized: Missing Authorization header.' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authErr } = await supabaseAdmin.auth.getUser(token);

    if (authErr || !user) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized: Invalid authentication session token.' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const body = await req.json().catch(() => ({}));
    const {
      clipId,
      outputRatio = '9:16',
      captionPreset = 'hormozi',
      cropMode = 'center_crop',
    } = body;

    if (!clipId || typeof clipId !== 'string' || !UUID_REGEX.test(clipId)) {
      return new Response(
        JSON.stringify({ error: 'Invalid or missing clipId. Must be a valid UUID string.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const safeRatio = ALLOWED_RATIOS.has(outputRatio) ? outputRatio : '9:16';
    const safePreset = ALLOWED_PRESETS.has(captionPreset) ? captionPreset : 'hormozi';
    const safeCropMode = ALLOWED_CROP_MODES.has(cropMode) ? cropMode : 'center_crop';

    // 2. Verify clip existence and ownership (prevents IDOR)
    const { data: clip, error: clipErr } = await supabaseAdmin
      .from('clips')
      .select('id, project_id, user_id, title, start_time, end_time, status, storage_path')
      .eq('id', clipId)
      .eq('user_id', user.id)
      .single();

    if (clipErr || !clip) {
      return new Response(
        JSON.stringify({ error: 'Clip not found or unauthorized cross-user access.' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. Verify parent project ownership and valid source
    const { data: project, error: projErr } = await supabaseAdmin
      .from('projects')
      .select('id, user_id, title, source_type, source_url, storage_path')
      .eq('id', clip.project_id)
      .eq('user_id', user.id)
      .single();

    if (projErr || !project || !project.storage_path) {
      return new Response(
        JSON.stringify({ error: 'Parent project not found or missing source reference.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { data: entitlement, error: entErr } = await supabaseAdmin
      .from('user_entitlements')
      .select('max_render_duration_seconds, max_upload_size_bytes')
      .eq('user_id', user.id)
      .maybeSingle();

    if (entErr) {
      return new Response(
        JSON.stringify({ error: 'Could not verify render entitlements.' }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const maxUploadBytes = Number(entitlement?.max_upload_size_bytes || 52428800);

    if (isUserOwnedUploadedPath(project.storage_path, user.id)) {
      const { data: actualSize, error: sizeErr } = await supabaseAdmin.rpc('get_object_storage_bytes', {
        p_bucket_id: 'raw-videos',
        p_storage_path: project.storage_path,
      });
      if (sizeErr) {
        return new Response(
          JSON.stringify({ error: 'Storage verification unavailable.' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (actualSize === null || Number(actualSize) <= 0) {
        return new Response(
          JSON.stringify({ error: 'Source video file is missing from raw-videos storage.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (Number(actualSize) > maxUploadBytes) {
        return new Response(
          JSON.stringify({ error: `Source file exceeds ${Math.round(maxUploadBytes / (1024 * 1024))} MB limit.` }),
          { status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    } else if (project.source_type === 'url' && isValidExternalMarker(project.storage_path, project.id)) {
      try {
        assertAllowedExternalVideoUrl(project.source_url);
      } catch (urlErr: any) {
        return new Response(
          JSON.stringify({ error: urlErr?.message || 'Forbidden external source URL.' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    } else {
      return new Response(
        JSON.stringify({ error: 'Forbidden: Storage path violates user folder and source isolation.' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 4. Enforce plan max clip render duration server-side
    const maxDuration = Number(entitlement?.max_render_duration_seconds || 180);
    const clipDuration = Number(clip.end_time) - Number(clip.start_time);
    if (!Number.isFinite(clipDuration) || clipDuration <= 0 || clipDuration > maxDuration) {
      return new Response(
        JSON.stringify({
          error: `Clip duration (${clipDuration.toFixed(1)}s) is invalid or exceeds ${maxDuration}s render limit.`,
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 5. Guard against duplicate active render jobs for this clip
    const { data: existingJobs } = await supabaseAdmin
      .from('worker_jobs')
      .select('id, status, progress, payload')
      .eq('project_id', project.id)
      .eq('job_type', 'ffmpeg_render')
      .in('status', ['pending', 'processing']);

    const activeJobForClip = existingJobs?.find(
      (j: any) => (j.payload as any)?.clip_id === clipId
    );

    if (activeJobForClip) {
      return new Response(
        JSON.stringify({
          success: true,
          jobId: activeJobForClip.id,
          status: activeJobForClip.status,
          progress: activeJobForClip.progress,
          message: `Render job is already ${activeJobForClip.status} for this clip.`,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 6. Admit render job via atomic server-side storage cap, concurrency, daily quota & burst guard
    const { data: admissionRows, error: admitErr } = await supabaseAdmin.rpc('admit_worker_job_with_quota', {
      p_user_id: user.id,
      p_project_id: project.id,
      p_job_type: 'ffmpeg_render',
      p_payload: {
        clip_id: clip.id,
        output_ratio: safeRatio,
        caption_preset: safePreset,
        crop_mode: safeCropMode,
        title: clip.title,
        start_time: clip.start_time,
        end_time: clip.end_time,
      },
      p_burst_limit_per_min: 8,
    });

    if (admitErr) {
      throw new Error(`Quota admission failed: ${admitErr.message}`);
    }

    const admission = Array.isArray(admissionRows) ? admissionRows[0] : admissionRows;
    if (!admission?.admitted || !admission?.job_id) {
      try {
        await supabaseAdmin.from('security_events').insert({
          user_id: user.id,
          event_type: 'render_quota_or_rate_rejected',
          details: { code: admission?.error_code || 'REJECTED', clip_id: clipId },
        });
      } catch {
        // non-fatal audit write
      }
      return new Response(
        JSON.stringify({
          code: admission?.error_code || 'QUOTA_EXCEEDED',
          error: admission?.error_message || 'Render quota or concurrency limit reached.',
        }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 7. Update clip status to 'rendering'
    await supabaseAdmin
      .from('clips')
      .update({ status: 'rendering' })
      .eq('id', clip.id);

    await wakeCloudWorkersIfConfigured();

    return new Response(
      JSON.stringify({
        success: true,
        jobId: admission.job_id,
        status: 'queued',
        message: 'Clip queued for cloud FFmpeg rendering.',
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    console.error('[render-clip] Dispatch error:', err?.message || err);
    return new Response(
      JSON.stringify({ error: 'Internal server error during render dispatch.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
