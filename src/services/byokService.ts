import { ByokAndUsageSummary } from '../types';
import { supabase, isSupabaseConfigured } from './supabase';
import { actionLogger } from '../utils/actionLogger';

async function extractFnError(error: any, fallback: string): Promise<string> {
  try {
    if (error?.context && typeof error.context.json === 'function') {
      const body = await error.context.json();
      if (body?.error) return String(body.error);
      if (body?.message) return String(body.message);
    }
  } catch {
    // ignore parse error
  }
  return error?.message || fallback;
}

export class ByokService {
  /**
   * Fetches masked BYOK key status, plan entitlements, live usage counters, and worker health.
   * NEVER receives or stores plaintext or encrypted API keys in browser memory/storage.
   */
  public static async getStatusAndUsage(): Promise<ByokAndUsageSummary | null> {
    if (!isSupabaseConfigured()) return null;

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'status' },
      });
      if (error || !data) {
        return null;
      }
      return data as ByokAndUsageSummary;
    } catch {
      return null;
    }
  }

  /**
   * Reconciles authoritative storage usage across raw-videos & rendered-clips after deletions.
   */
  public static async reconcileStorage(): Promise<ByokAndUsageSummary | null> {
    if (!isSupabaseConfigured()) return null;
    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'reconcile_storage' },
      });
      if (error || !data) return null;
      return data as ByokAndUsageSummary;
    } catch {
      return null;
    }
  }

  /**
   * Validates a user-supplied Gemini API key against Google servers and stores it
   * encrypted via AES-256-GCM on the backend. Never writes to localStorage.
   */
  public static async validateAndSaveKey(
    apiKey: string
  ): Promise<{ success: boolean; error?: string; summary?: ByokAndUsageSummary }> {
    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Cloud authentication is required to store an encrypted API key.' };
    }

    const cleanKey = apiKey.trim();
    if (cleanKey.length < 20) {
      return { success: false, error: 'Please enter a valid Google Gemini API key.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'validate_and_save', apiKey: cleanKey },
      });

      if (error || !data?.valid) {
        const msg = error
          ? await extractFnError(error, 'Failed to validate Gemini API key.')
          : data?.error || 'Gemini API key validation failed.';
        actionLogger.log('BYOK Settings', `Key validation failed: ${msg}`, 'error');
        return { success: false, error: msg };
      }

      actionLogger.log('BYOK Settings', `Validated & encrypted personal Gemini key (${data.byok?.maskedHint || 'masked'})`, 'success');
      return {
        success: true,
        summary: {
          byok: data.byok,
          entitlements: data.entitlements,
          usage: data.usage,
          workers: data.workers,
        },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unexpected BYOK validation error.';
      return { success: false, error: msg };
    }
  }

  /**
   * Re-tests the currently saved encrypted Gemini API key on the server.
   */
  public static async testSavedKey(): Promise<{
    valid: boolean;
    error?: string;
    summary?: ByokAndUsageSummary;
  }> {
    if (!isSupabaseConfigured()) {
      return { valid: false, error: 'Supabase configuration required.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'test' },
      });

      if (error) {
        const msg = await extractFnError(error, 'Could not test saved Gemini key.');
        actionLogger.log('BYOK Test', msg, 'error');
        return { valid: false, error: msg };
      }

      const valid = Boolean(data?.valid);
      actionLogger.log('BYOK Test', valid ? 'Saved Gemini API key verified active' : `Key test failed: ${data?.error || 'invalid'}`, valid ? 'success' : 'error');
      return {
        valid,
        error: data?.error,
        summary: data?.byok
          ? { byok: data.byok, entitlements: data.entitlements, usage: data.usage, workers: data.workers }
          : undefined,
      };
    } catch (err: unknown) {
      return { valid: false, error: err instanceof Error ? err.message : 'Connection test error' };
    }
  }

  /**
   * Deletes the user's stored Gemini API key from backend storage.
   */
  public static async deleteSavedKey(): Promise<{
    success: boolean;
    error?: string;
    summary?: ByokAndUsageSummary;
  }> {
    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Supabase configuration required.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'delete' },
      });

      if (error) {
        const msg = await extractFnError(error, 'Failed to delete Gemini key.');
        return { success: false, error: msg };
      }

      actionLogger.log('BYOK Settings', 'Deleted personal Gemini API key', 'info');
      return {
        success: true,
        summary: data?.byok
          ? { byok: data.byok, entitlements: data.entitlements, usage: data.usage, workers: data.workers }
          : undefined,
      };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Failed to delete key' };
    }
  }

  /**
   * Fail-closed pre-flight check enforcing upload file size & user storage quotas.
   */
  public static async checkUploadQuota(
    fileSizeBytes: number
  ): Promise<{ allowed: boolean; error?: string }> {
    if (!isSupabaseConfigured()) {
      return { allowed: false, error: 'Cloud storage service is not configured.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'check_upload_quota', fileSizeBytes },
      });

      if (error) {
        const msg = await extractFnError(error, 'Upload quota verification failed.');
        return { allowed: false, error: msg };
      }

      if (!data || data.allowed !== true) {
        return { allowed: false, error: data?.error || 'Upload quota exceeded.' };
      }

      return { allowed: true };
    } catch {
      return { allowed: false, error: 'Could not verify upload quota. Upload rejected safely.' };
    }
  }

  /**
   * Reserves upload quota atomically on the server and issues a single-use signed upload URL.
   * Fails closed if quota verification fails or is unreachable.
   */
  public static async authorizeUpload(
    projectId: string,
    fileName: string,
    fileSizeBytes: number
  ): Promise<{
    allowed: boolean;
    storagePath?: string;
    signedUrl?: string;
    token?: string;
    error?: string;
  }> {
    if (!isSupabaseConfigured()) {
      return { allowed: false, error: 'Cloud authentication required for uploads.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'authorize_upload', projectId, fileName, fileSizeBytes },
      });

      if (error) {
        const msg = await extractFnError(error, 'Upload authorization rejected by server.');
        return { allowed: false, error: msg };
      }

      if (!data?.allowed || !data?.signedUrl || !data?.storagePath) {
        return { allowed: false, error: data?.error || 'Upload authorization denied.' };
      }

      return {
        allowed: true,
        storagePath: data.storagePath,
        signedUrl: data.signedUrl,
        token: data.token,
      };
    } catch (err: unknown) {
      return {
        allowed: false,
        error: err instanceof Error ? err.message : 'Upload authorization service unavailable.',
      };
    }
  }

  /**
   * Verifies actual uploaded byte count in storage.objects and finalizes quota reservation.
   */
  public static async finalizeUpload(
    projectId: string,
    storagePath: string
  ): Promise<{ allowed: boolean; actualBytes?: number; error?: string }> {
    if (!isSupabaseConfigured()) {
      return { allowed: false, error: 'Cloud authentication required.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('manage-byok-key', {
        body: { action: 'finalize_upload', projectId, storagePath },
      });

      if (error) {
        const msg = await extractFnError(error, 'Upload verification failed.');
        return { allowed: false, error: msg };
      }

      if (!data?.allowed) {
        return { allowed: false, error: data?.error || 'Uploaded object failed quota verification.' };
      }

      return { allowed: true, actualBytes: data.actualBytes };
    } catch {
      return { allowed: false, error: 'Could not finalize storage quota check.' };
    }
  }

  /**
   * Permanently deletes the signed-in user's account, storage files, credentials & projects.
   */
  public static async deleteAccount(): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Cloud authentication is not configured.' };
    }

    try {
      const { data, error } = await supabase.functions.invoke('delete-account', {
        body: { confirm: 'DELETE_MY_ACCOUNT' },
      });

      if (error) {
        const msg = await extractFnError(error, 'Failed to delete account.');
        return { success: false, error: msg };
      }

      if (!data?.deleted) {
        return { success: false, error: data?.error || 'Account deletion could not be completed.' };
      }

      return { success: true };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Account deletion request failed.',
      };
    }
  }
}
