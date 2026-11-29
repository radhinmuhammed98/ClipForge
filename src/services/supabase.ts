import { createClient, SupabaseClient } from '@supabase/supabase-js';

export const supabaseUrl: string =
  import.meta.env.VITE_SUPABASE_URL ||
  import.meta.env.NEXT_PUBLIC_SUPABASE_URL ||
  '';
export const supabaseAnonKey: string =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  import.meta.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  import.meta.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  '';
export const STORAGE_BUCKET =
  import.meta.env.VITE_SUPABASE_STORAGE_BUCKET ||
  import.meta.env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET ||
  'raw-videos';

/**
 * Checks whether valid Supabase configuration is present in environment variables.
 */
export function isSupabaseConfigured(): boolean {
  if (!supabaseUrl || !supabaseAnonKey) return false;
  if (
    supabaseUrl.includes('your-project-id') ||
    supabaseUrl.includes('your-project.supabase.co') ||
    supabaseAnonKey === 'your-supabase-public-anon-key'
  ) {
    return false;
  }
  return supabaseUrl.startsWith('https://');
}

/**
 * Safe Supabase client initialization.
 * If credentials are not yet configured, creates a mock/fallback client so that the UI
 * can render gracefully with instructions instead of throwing a fatal constructor error.
 */
export const supabase: SupabaseClient = isSupabaseConfigured()
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : (createClient('https://placeholder-domain-clipforge.supabase.co', 'placeholder-anon-key-clipforge', {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    }));

/**
 * Generates an isolated user storage path for uploaded raw videos.
 * Architecture format: {userId}/{projectId}/{timestamp}_{filename}
 */
export function getStorageVideoPath(userId: string, projectId: string, fileName: string): string {
  const sanitized = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${userId}/${projectId}/${Date.now()}_${sanitized}`;
}
