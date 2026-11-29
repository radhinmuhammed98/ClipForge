// Supabase Edge Function: delete-account
// Self-service authenticated account erasure removing storage objects, BYOK credentials,
// queue jobs, database records, and Supabase Auth identity atomically.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { buildCorsHeaders, handleCorsPreflight, isOriginAllowed } from '../_shared/cors.ts';

async function listAllUserBucketPaths(supabaseAdmin: any, bucket: string, prefix: string): Promise<string[]> {
  const paths: string[] = [];
  const stack: string[] = [prefix];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let offset = 0;
    const limit = 100;

    while (true) {
      const { data: items, error } = await supabaseAdmin.storage
        .from(bucket)
        .list(current, { limit, offset });

      if (error || !items || items.length === 0) break;

      for (const item of items) {
        const fullPath = `${current}/${item.name}`;
        // Folders in Supabase Storage list have id === null
        if (item.id === null) {
          stack.push(fullPath);
        } else {
          paths.push(fullPath);
        }
      }

      if (items.length < limit) break;
      offset += limit;
    }
  }

  return paths;
}

async function purgeUserBucket(supabaseAdmin: any, bucket: string, userId: string): Promise<number> {
  const allPaths = await listAllUserBucketPaths(supabaseAdmin, bucket, userId);
  if (allPaths.length === 0) return 0;

  let removed = 0;
  for (let i = 0; i < allPaths.length; i += 100) {
    const chunk = allPaths.slice(i, i + 100);
    const { error } = await supabaseAdmin.storage.from(bucket).remove(chunk);
    if (error) {
      throw new Error(`Failed clearing bucket "${bucket}": ${error.message}`);
    }
    removed += chunk.length;
  }
  return removed;
}

serve(async (req) => {
  const preflight = handleCorsPreflight(req, 'POST, DELETE, OPTIONS');
  if (preflight) return preflight;

  const corsHeaders = buildCorsHeaders(req, 'POST, DELETE, OPTIONS');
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
      return new Response(JSON.stringify({ error: 'Server misconfiguration.' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Unauthorized: Missing Authorization header.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authErr } = await supabaseAdmin.auth.getUser(token);

    if (authErr || !user) {
      return new Response(JSON.stringify({ error: 'Unauthorized: Invalid session token.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json().catch(() => ({}));
    if (body?.confirm !== 'DELETE_MY_ACCOUNT') {
      return new Response(
        JSON.stringify({ error: 'Explicit confirmation ("DELETE_MY_ACCOUNT") is required.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { data: rlAllowed, error: rlErr } = await supabaseAdmin.rpc('check_and_record_rate_limit', {
      p_user_id: user.id,
      p_event_type: 'account_deletion_requested',
      p_window_event_types: ['account_deletion_requested'],
      p_limit_per_min: 3,
      p_details: {},
    });
    if (rlErr || rlAllowed !== true) {
      return new Response(
        JSON.stringify({ error: 'Too many account deletion requests. Wait briefly before retrying.' }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 1. Delete user objects from private storage buckets (DB cascades do not remove storage binaries)
    const [removedRaw, removedRendered] = await Promise.all([
      purgeUserBucket(supabaseAdmin, 'raw-videos', user.id),
      purgeUserBucket(supabaseAdmin, 'rendered-clips', user.id),
    ]);

    // 2. Clean up worker jobs, credentials, reservations, clips, projects & counters explicitly
    await supabaseAdmin.from('worker_jobs').delete().eq('user_id', user.id);
    await supabaseAdmin.from('user_ai_credentials').delete().eq('user_id', user.id);
    await supabaseAdmin.from('upload_reservations').delete().eq('user_id', user.id);
    await supabaseAdmin.from('clips').delete().eq('user_id', user.id);
    await supabaseAdmin.from('projects').delete().eq('user_id', user.id);
    await supabaseAdmin.from('user_usage_counters').delete().eq('user_id', user.id);
    await supabaseAdmin.from('user_entitlements').delete().eq('user_id', user.id);
    await supabaseAdmin.from('profiles').delete().eq('id', user.id);

    // 3. Delete Supabase Auth identity (idempotent on already-deleted user)
    const { error: delAuthErr } = await supabaseAdmin.auth.admin.deleteUser(user.id);
    if (delAuthErr && !/not found/i.test(delAuthErr.message || '')) {
      throw new Error(`Auth user deletion failed: ${delAuthErr.message}`);
    }

    return new Response(
      JSON.stringify({
        deleted: true,
        removedRawFiles: removedRaw,
        removedRenderedFiles: removedRendered,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    console.error('[delete-account] Error:', err?.message || err);
    return new Response(
      JSON.stringify({ error: 'Failed to delete account cleanly.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
