// Supabase Edge Function: process-video-ai
// Cloud job dispatcher enforcing BYOK Gemini key presence, server-verified storage/URL rules,
// per-user quotas, rate limits, and path isolation.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { buildCorsHeaders, handleCorsPreflight, isOriginAllowed } from '../_shared/cors.ts';
import { assertAllowedExternalVideoUrl, isUserOwnedUploadedPath, wakeCloudWorkersIfConfigured } from '../_shared/urlSecurity.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    const { projectId } = body;
    if (!projectId || typeof projectId !== 'string' || !UUID_REGEX.test(projectId)) {
      return new Response(
        JSON.stringify({ error: 'Invalid or missing projectId. Must be a valid UUID string.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 2. Verify project ownership (prevents IDOR)
    const { data: project, error: projErr } = await supabaseAdmin
      .from('projects')
      .select('id, user_id, title, status, source_type, storage_path, source_url, output_ratio, caption_preset, workflow')
      .eq('id', projectId)
      .eq('user_id', user.id)
      .single();

    if (projErr || !project) {
      return new Response(
        JSON.stringify({ error: 'Project not found or unauthorized cross-user access.' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. Load user entitlements & validate source strictly
    const { data: ent, error: entErr } = await supabaseAdmin
      .from('user_entitlements')
      .select('max_upload_size_bytes, max_storage_bytes, plan_tier')
      .eq('user_id', user.id)
      .maybeSingle();

    if (entErr) {
      return new Response(
        JSON.stringify({ error: 'Could not verify account entitlements.' }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const maxUploadBytes = Number(ent?.max_upload_size_bytes || 52428800);
    let canonicalSourceUrl = project.source_url || null;

    if (project.source_type === 'upload') {
      if (!isUserOwnedUploadedPath(project.storage_path, user.id)) {
        return new Response(
          JSON.stringify({ error: 'Forbidden: Uploaded project storage_path violates user folder isolation.' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: actualSize, error: sizeErr } = await supabaseAdmin.rpc('get_object_storage_bytes', {
        p_bucket_id: 'raw-videos',
        p_storage_path: project.storage_path,
      });

      if (sizeErr) {
        return new Response(
          JSON.stringify({ error: 'Storage verification service unavailable.' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (actualSize === null || Number(actualSize) <= 0) {
        return new Response(
          JSON.stringify({ error: 'Uploaded video file not found in storage. Re-upload the video before processing.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (Number(actualSize) > maxUploadBytes) {
        return new Response(
          JSON.stringify({
            code: 'FILE_TOO_LARGE',
            error: `Uploaded file exceeds your ${Math.round(maxUploadBytes / (1024 * 1024))} MB limit.`,
          }),
          { status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    } else if (project.source_type === 'url') {
      try {
        canonicalSourceUrl = assertAllowedExternalVideoUrl(project.source_url);
      } catch (urlErr: any) {
        return new Response(
          JSON.stringify({ error: urlErr?.message || 'Unsupported or unsafe external video URL.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    } else {
      return new Response(
        JSON.stringify({ error: 'Invalid project source_type.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 4. BYOK Enforcement: Verify user has configured a valid personal Gemini API key
    const { data: byokCred } = await supabaseAdmin
      .from('user_ai_credentials')
      .select('status')
      .eq('user_id', user.id)
      .maybeSingle();

    if (!byokCred) {
      return new Response(
        JSON.stringify({
          code: 'BYOK_KEY_MISSING',
          error: 'Gemini API key required: Configure and validate your personal Gemini API key in Settings before running AI analysis.',
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (byokCred.status !== 'valid') {
      return new Response(
        JSON.stringify({
          code: 'BYOK_KEY_INVALID',
          error: 'Your saved Gemini API key is invalid or revoked. Update and re-test it in Settings before running AI analysis.',
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 5. Prevent duplicate active AI job for this project
    const { data: existingJob } = await supabaseAdmin
      .from('worker_jobs')
      .select('id, status')
      .eq('project_id', projectId)
      .eq('job_type', 'ai_analysis')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingJob && (existingJob.status === 'processing' || existingJob.status === 'pending')) {
      return new Response(
        JSON.stringify({
          success: true,
          jobId: existingJob.id,
          status: existingJob.status,
          message: `AI analysis job is already ${existingJob.status} for this project.`,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 6. Enforce server-side concurrency, daily AI quota, burst limit & authoritative storage cap atomically
    const { data: admissionRows, error: admitErr } = await supabaseAdmin.rpc('admit_worker_job_with_quota', {
      p_user_id: user.id,
      p_project_id: projectId,
      p_job_type: 'ai_analysis',
      p_payload: {
        title: project.title,
        storage_path: project.source_type === 'upload' ? project.storage_path : null,
        source_url: canonicalSourceUrl,
        output_ratio: project.output_ratio,
        caption_preset: project.caption_preset,
        workflow: project.workflow || 'review_first',
      },
      p_burst_limit_per_min: 6,
    });

    if (admitErr) {
      throw new Error(`Quota admission error: ${admitErr.message}`);
    }

    const admission = Array.isArray(admissionRows) ? admissionRows[0] : admissionRows;
    if (!admission?.admitted || !admission?.job_id) {
      try {
        await supabaseAdmin.from('security_events').insert({
          user_id: user.id,
          event_type: 'ai_quota_or_rate_rejected',
          details: { code: admission?.error_code || 'REJECTED', project_id: projectId },
        });
      } catch {
        // non-fatal audit write
      }
      return new Response(
        JSON.stringify({
          code: admission?.error_code || 'QUOTA_EXCEEDED',
          error: admission?.error_message || 'AI processing limit reached. Please wait or review usage quotas.',
        }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 7. Update project status to queued
    await supabaseAdmin
      .from('projects')
      .update({
        status: 'queued',
        error: null,
        ...(canonicalSourceUrl && project.source_type === 'url' ? { source_url: canonicalSourceUrl } : {}),
      })
      .eq('id', projectId);

    await wakeCloudWorkersIfConfigured();

    return new Response(
      JSON.stringify({
        success: true,
        jobId: admission.job_id,
        status: 'queued',
        message: 'Video queued for background AI analysis using your personal Gemini API key.',
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    console.error('[process-video-ai] Dispatch error:', err?.message || err);
    return new Response(
      JSON.stringify({ error: 'Internal server error during AI job dispatch.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
