// Supabase Edge Function: manage-byok-key
// Server-side multi-tenant BYOK Gemini key validation, encrypted storage,
// authoritative storage upload reservation/finalization, and live worker health telemetry.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { encryptByokKey, decryptByokKey } from '../_shared/cryptoByok.ts';
import { buildCorsHeaders, handleCorsPreflight, isOriginAllowed } from '../_shared/cors.ts';
import { isUserOwnedUploadedPath, wakeCloudWorkersIfConfigured } from '../_shared/urlSecurity.ts';

const MAX_KEY_VALIDATIONS_PER_MIN = 10;
const MAX_UPLOAD_AUTHS_PER_MIN = 12;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER_HEARTBEAT_TTL_MS = 90 * 1000;

async function validateGeminiKeyWithGoogle(
  apiKey: string
): Promise<{ valid: boolean; reason?: string; upstreamStatus?: number }> {
  try {
    // Pass API key strictly in request header rather than URL query string
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey,
      },
    });

    if (res.ok) {
      return { valid: true, upstreamStatus: res.status };
    }

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return {
        valid: false,
        upstreamStatus: res.status,
        reason: 'Google rejected this Gemini API key. Verify the key is active and enabled for the Gemini API.',
      };
    }

    if (res.status === 429) {
      return {
        valid: false,
        upstreamStatus: res.status,
        reason: 'Google Gemini API rate limit or quota exceeded for this key.',
      };
    }

    return {
      valid: false,
      upstreamStatus: res.status,
      reason: `Google Gemini API returned HTTP ${res.status} while validating the key.`,
    };
  } catch {
    return {
      valid: false,
      reason: 'Network timeout while contacting Google Gemini API to validate key.',
    };
  }
}

serve(async (req) => {
  const preflight = handleCorsPreflight(req, 'GET, POST, DELETE, OPTIONS');
  if (preflight) return preflight;

  const corsHeaders = buildCorsHeaders(req, 'GET, POST, DELETE, OPTIONS');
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
        JSON.stringify({ error: 'Unauthorized: Invalid session token.' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}));
    const action = req.method === 'DELETE'
      ? 'delete'
      : req.method === 'GET'
      ? 'status'
      : (body.action || 'status');

    // Helper: load credential summary, authoritative usage, entitlements, and worker health
    const getStatusPayload = async ({ strictSync = false }: { strictSync?: boolean } = {}) => {
      const { error: syncErr } = await supabaseAdmin.rpc('sync_user_storage_usage', { p_user_id: user.id });
      if (syncErr && strictSync) {
        throw new Error(`Storage sync unavailable: ${syncErr.message}`);
      }

      const [
        { data: cred },
        { data: ent },
        { data: usage },
        { count: activeJobsCount },
        { data: heartbeats },
      ] = await Promise.all([
        supabaseAdmin
          .from('user_ai_credentials')
          .select('provider, key_masked_hint, encryption_key_version, status, last_validated_at, validation_error, updated_at')
          .eq('user_id', user.id)
          .maybeSingle(),
        supabaseAdmin
          .from('user_entitlements')
          .select('plan_tier, max_storage_bytes, max_upload_size_bytes, max_concurrent_jobs, max_ai_jobs_per_day, max_renders_per_day, max_render_duration_seconds')
          .eq('user_id', user.id)
          .maybeSingle(),
        supabaseAdmin
          .from('user_usage_counters')
          .select('period_start, uploaded_video_count, total_storage_bytes, ai_jobs_submitted_total, ai_jobs_submitted_today, ai_analyses_succeeded, rendered_clips_total, rendered_clips_today, total_rendered_duration_seconds')
          .eq('user_id', user.id)
          .maybeSingle(),
        supabaseAdmin
          .from('worker_jobs')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', user.id)
          .in('status', ['pending', 'processing']),
        supabaseAdmin
          .from('worker_heartbeats')
          .select('worker_type, status, last_seen_at')
          .order('last_seen_at', { ascending: false })
          .limit(10),
      ]);

      const nowMs = Date.now();
      const freshHeartbeats = (heartbeats || []).filter((hb: any) => {
        if (!hb?.last_seen_at || hb.status !== 'online') return false;
        const ts = Date.parse(hb.last_seen_at);
        return Number.isFinite(ts) && (nowMs - ts) <= WORKER_HEARTBEAT_TTL_MS;
      });
      const aiOnline = freshHeartbeats.some((hb: any) => hb.worker_type === 'ai');
      const renderOnline = freshHeartbeats.some((hb: any) => hb.worker_type === 'render');
      const latestHeartbeat = (heartbeats || [])[0]?.last_seen_at || null;

      return {
        byok: cred
          ? {
              configured: true,
              provider: cred.provider,
              status: cred.status,
              maskedHint: cred.key_masked_hint,
              keyVersion: cred.encryption_key_version,
              lastValidatedAt: cred.last_validated_at,
              validationError: cred.validation_error,
            }
          : {
              configured: false,
              provider: 'gemini',
              status: 'missing',
              maskedHint: null,
              keyVersion: null,
              lastValidatedAt: null,
              validationError: null,
            },
        entitlements: ent || {
          plan_tier: 'free',
          max_storage_bytes: 524288000,
          max_upload_size_bytes: 52428800,
          max_concurrent_jobs: 2,
          max_ai_jobs_per_day: 15,
          max_renders_per_day: 30,
          max_render_duration_seconds: 180,
        },
        usage: {
          ...(usage || {
            period_start: new Date().toISOString().slice(0, 10),
            uploaded_video_count: 0,
            total_storage_bytes: 0,
            ai_jobs_submitted_total: 0,
            ai_jobs_submitted_today: 0,
            ai_analyses_succeeded: 0,
            rendered_clips_total: 0,
            rendered_clips_today: 0,
            total_rendered_duration_seconds: 0,
          }),
          active_concurrent_jobs: activeJobsCount || 0,
        },
        workers: {
          status: aiOnline || renderOnline ? 'online' : 'unavailable',
          aiOnline,
          renderOnline,
          lastHeartbeatAt: latestHeartbeat,
        },
      };
    };

    const enforceRateLimit = async (
      eventType: string,
      windowTypes: string[],
      limitPerMin: number,
      details: Record<string, unknown> = {}
    ): Promise<boolean> => {
      const { data: allowed, error: rlErr } = await supabaseAdmin.rpc('check_and_record_rate_limit', {
        p_user_id: user.id,
        p_event_type: eventType,
        p_window_event_types: windowTypes,
        p_limit_per_min: limitPerMin,
        p_details: details,
      });
      if (rlErr) {
        throw new Error(`Rate limit verification unavailable: ${rlErr.message}`);
      }
      return allowed === true;
    };

    if (action === 'status' || action === 'reconcile_storage') {
      const payload = await getStatusPayload({ strictSync: action === 'reconcile_storage' });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'check_upload_quota') {
      const fileSizeBytes = Number(body.fileSizeBytes || 0);
      const payload = await getStatusPayload({ strictSync: true });
      const maxUpload = Number(payload.entitlements.max_upload_size_bytes || 52428800);
      const maxStorage = Number(payload.entitlements.max_storage_bytes || 524288000);
      const usedStorage = Number(payload.usage.total_storage_bytes || 0);

      if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'INVALID_SIZE', error: 'File size must be greater than zero bytes.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (fileSizeBytes > maxUpload) {
        return new Response(
          JSON.stringify({
            allowed: false,
            code: 'FILE_TOO_LARGE',
            error: `File exceeds ${Math.round(maxUpload / (1024 * 1024))} MB upload limit for the ${payload.entitlements.plan_tier} plan.`,
          }),
          { status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (usedStorage + fileSizeBytes > maxStorage) {
        return new Response(
          JSON.stringify({
            allowed: false,
            code: 'STORAGE_QUOTA_EXCEEDED',
            error: `Upload would exceed your ${Math.round(maxStorage / (1024 * 1024))} MB storage quota across raw videos and rendered clips.`,
          }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ allowed: true, entitlements: payload.entitlements, usage: payload.usage }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'authorize_upload') {
      const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
      const rawFileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
      const fileSizeBytes = Number(body.fileSizeBytes || 0);

      if (!UUID_REGEX.test(projectId)) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'INVALID_PROJECT', error: 'Valid projectId UUID is required.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (!rawFileName) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'INVALID_FILENAME', error: 'Valid fileName is required.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const rateAllowed = await enforceRateLimit(
        'upload_authorized',
        ['upload_authorized'],
        MAX_UPLOAD_AUTHS_PER_MIN,
        { project_id: projectId }
      );
      if (!rateAllowed) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'RATE_LIMIT_EXCEEDED', error: 'Too many upload authorization requests. Wait a minute before retrying.' }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const safeFileName = rawFileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 140) || 'video.mp4';
      const storagePath = `${user.id}/${projectId}/${Date.now()}_${safeFileName}`;

      const { data: resRows, error: resErr } = await supabaseAdmin.rpc('reserve_upload_quota', {
        p_user_id: user.id,
        p_project_id: projectId,
        p_storage_path: storagePath,
        p_claimed_bytes: Math.trunc(fileSizeBytes),
      });

      if (resErr) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'QUOTA_SERVICE_ERROR', error: 'Upload rejected: could not verify storage quota atomically.' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const reservation = Array.isArray(resRows) ? resRows[0] : resRows;
      if (!reservation?.allowed) {
        const status = reservation?.error_code === 'FILE_TOO_LARGE' ? 413 : reservation?.error_code === 'STORAGE_QUOTA_EXCEEDED' ? 429 : 400;
        return new Response(
          JSON.stringify({
            allowed: false,
            code: reservation?.error_code || 'QUOTA_EXCEEDED',
            error: reservation?.error_message || 'Upload rejected by storage quota.',
          }),
          { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: signedUpload, error: signErr } = await supabaseAdmin.storage
        .from('raw-videos')
        .createSignedUploadUrl(storagePath);

      if (signErr || !signedUpload?.signedUrl || !signedUpload?.token) {
        await supabaseAdmin
          .from('upload_reservations')
          .update({ status: 'expired' })
          .eq('id', reservation.reservation_id);

        return new Response(
          JSON.stringify({ allowed: false, code: 'SIGNED_UPLOAD_ERROR', error: 'Could not issue authorized upload URL.' }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      await wakeCloudWorkersIfConfigured();

      return new Response(
        JSON.stringify({
          allowed: true,
          reservationId: reservation.reservation_id,
          storagePath,
          signedUrl: signedUpload.signedUrl,
          token: signedUpload.token,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (action === 'finalize_upload') {
      const storagePath = typeof body.storagePath === 'string' ? body.storagePath.trim() : '';
      const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';

      if (!isUserOwnedUploadedPath(storagePath, user.id)) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'INVALID_PATH', error: 'Storage path violates user folder isolation.' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: finRows, error: finErr } = await supabaseAdmin.rpc('finalize_upload_quota', {
        p_user_id: user.id,
        p_storage_path: storagePath,
      });

      if (finErr) {
        return new Response(
          JSON.stringify({ allowed: false, code: 'QUOTA_SERVICE_ERROR', error: 'Could not verify finalized storage object.' }),
          { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const result = Array.isArray(finRows) ? finRows[0] : finRows;
      if (!result?.allowed) {
        // Delete unauthorized/oversized uploaded object cleanly
        try {
          await supabaseAdmin.storage.from('raw-videos').remove([storagePath]);
        } catch {}
        try {
          await supabaseAdmin.rpc('sync_user_storage_usage', { p_user_id: user.id });
        } catch {}
        await supabaseAdmin.from('security_events').insert({
          user_id: user.id,
          event_type: 'upload_quota_violation_deleted',
          details: { code: result?.error_code || 'VIOLATION', actual_bytes: result?.actual_bytes || 0 },
        });

        const status = result?.error_code === 'FILE_TOO_LARGE' ? 413 : result?.error_code === 'STORAGE_QUOTA_EXCEEDED' ? 429 : 400;
        return new Response(
          JSON.stringify({
            allowed: false,
            code: result?.error_code || 'QUOTA_EXCEEDED',
            error: result?.error_message || 'Uploaded file violated storage quota and was removed.',
          }),
          { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (UUID_REGEX.test(projectId)) {
        await supabaseAdmin
          .from('projects')
          .update({ file_size: result.actual_bytes })
          .eq('id', projectId)
          .eq('user_id', user.id);
      }

      const payload = await getStatusPayload();
      return new Response(
        JSON.stringify({ allowed: true, actualBytes: result.actual_bytes, ...payload }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (action === 'validate_and_save') {
      const rateAllowed = await enforceRateLimit(
        'byok_validation_attempt',
        ['byok_validation_attempt', 'byok_key_saved', 'byok_validation_failed', 'byok_key_tested'],
        MAX_KEY_VALIDATIONS_PER_MIN
      );

      if (!rateAllowed) {
        return new Response(
          JSON.stringify({ error: 'Rate limit exceeded: Too many key validation requests. Wait a minute before retrying.' }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      let rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (rawKey.length < 20 || rawKey.length > 256 || /\s/.test(rawKey)) {
        return new Response(
          JSON.stringify({ error: 'Invalid Gemini API key format.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const check = await validateGeminiKeyWithGoogle(rawKey);
      if (!check.valid) {
        rawKey = '';
        await supabaseAdmin.from('security_events').insert({
          user_id: user.id,
          event_type: 'byok_validation_failed',
          details: { upstream_status: check.upstreamStatus || null },
        });
        return new Response(
          JSON.stringify({ valid: false, error: check.reason || 'Gemini API key validation failed.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const encrypted = await encryptByokKey(rawKey, user.id, 'gemini');
      rawKey = '';

      const nowIso = new Date().toISOString();
      const { error: upsertErr } = await supabaseAdmin
        .from('user_ai_credentials')
        .upsert({
          user_id: user.id,
          provider: 'gemini',
          ...encrypted,
          status: 'valid',
          last_validated_at: nowIso,
          validation_error: null,
        });

      if (upsertErr) {
        throw new Error(`Credential persistence error: ${upsertErr.message}`);
      }

      await supabaseAdmin.from('security_events').insert({
        user_id: user.id,
        event_type: 'byok_key_saved',
        details: { key_version: encrypted.encryption_key_version, masked_hint: encrypted.key_masked_hint },
      });

      const payload = await getStatusPayload();
      return new Response(JSON.stringify({ valid: true, ...payload }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'test') {
      const rateAllowed = await enforceRateLimit(
        'byok_key_tested',
        ['byok_validation_attempt', 'byok_key_saved', 'byok_validation_failed', 'byok_key_tested'],
        MAX_KEY_VALIDATIONS_PER_MIN
      );

      if (!rateAllowed) {
        return new Response(
          JSON.stringify({ valid: false, error: 'Rate limit exceeded: Too many key test requests. Wait a minute before retrying.' }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const { data: cred } = await supabaseAdmin
        .from('user_ai_credentials')
        .select('*')
        .eq('user_id', user.id)
        .maybeSingle();

      if (!cred) {
        return new Response(
          JSON.stringify({ valid: false, error: 'No saved Gemini API key found for your account.' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      let plainKey = await decryptByokKey(cred, user.id, 'gemini');
      const check = await validateGeminiKeyWithGoogle(plainKey);
      plainKey = '';

      const nowIso = new Date().toISOString();
      await supabaseAdmin
        .from('user_ai_credentials')
        .update({
          status: check.valid ? 'valid' : 'invalid',
          last_validated_at: nowIso,
          validation_error: check.valid ? null : (check.reason || 'Key validation failed.'),
        })
        .eq('user_id', user.id);

      const payload = await getStatusPayload();
      return new Response(
        JSON.stringify({
          valid: check.valid,
          error: check.valid ? undefined : check.reason,
          ...payload,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (action === 'delete') {
      const rateAllowed = await enforceRateLimit('byok_key_deleted', ['byok_key_deleted'], 6);
      if (!rateAllowed) {
        return new Response(
          JSON.stringify({ error: 'Rate limit exceeded for key deletion.' }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      await supabaseAdmin
        .from('user_ai_credentials')
        .delete()
        .eq('user_id', user.id);

      const payload = await getStatusPayload();
      return new Response(JSON.stringify({ deleted: true, ...payload }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(
      JSON.stringify({ error: `Unsupported action "${action}".` }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    console.error('[manage-byok-key] Server error:', err?.message || err);
    return new Response(
      JSON.stringify({ error: 'Internal server error handling API credential request.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
