import React, { useState, useEffect } from 'react';
import { UserSettings, AspectRatio, WorkflowType, CaptionPresetId, ByokAndUsageSummary } from '../types';
import { Input } from '../components/common/Input';
import { Select } from '../components/common/Select';
import { Button } from '../components/common/Button';
import { Card } from '../components/common/Card';
import { Modal } from '../components/common/Modal';
import { UsageQuotaPanel } from '../components/dashboard/UsageQuotaPanel';
import { ProjectService } from '../services/projectService';
import { ByokService } from '../services/byokService';
import { formatFileSize } from '../utils/formatters';
import { useAuth } from '../contexts/AuthContext';
import { supabase, STORAGE_BUCKET, supabaseUrl } from '../services/supabase';
import {
  Settings,
  Database,
  HardDrive,
  ShieldCheck,
  CheckCircle2,
  Save,
  Server,
  Zap,
  Key,
  ExternalLink,
  Trash2,
  AlertCircle,
  RefreshCw,
  Eye,
  EyeOff,
} from 'lucide-react';

export interface SettingsPageProps {
  byokSummary?: ByokAndUsageSummary | null;
  onByokUpdated?: () => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({ byokSummary, onByokUpdated }) => {
  const { user, profile, isConfigured, refreshProfile, signOut } = useAuth();
  const [settings, setSettings] = useState<UserSettings>(() => ProjectService.getSettings());
  const [isSaved, setIsSaved] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Account Deletion State
  const [isDeleteAccountOpen, setIsDeleteAccountOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [deleteAccountError, setDeleteAccountError] = useState<string | null>(null);

  // BYOK Gemini API Key State (input cleared immediately on save; saved secret never fetched back)
  const [localSummary, setLocalSummary] = useState<ByokAndUsageSummary | null>(byokSummary || null);
  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [showKeyInput, setShowKeyInput] = useState(false);
  const [isValidatingKey, setIsValidatingKey] = useState(false);
  const [isTestingKey, setIsTestingKey] = useState(false);
  const [isDeletingKey, setIsDeletingKey] = useState(false);
  const [byokNotice, setByokNotice] = useState<{ text: string; isError: boolean } | null>(null);

  useEffect(() => {
    if (byokSummary) setLocalSummary(byokSummary);
  }, [byokSummary]);

  useEffect(() => {
    if (!user || !isConfigured) {
      setLocalSummary(null);
      return;
    }
    ByokService.getStatusAndUsage().then((res) => {
      if (res) setLocalSummary(res);
    });
  }, [user?.id, isConfigured]);

  const handleSaveByokKey = async () => {
    if (!geminiKeyInput.trim()) {
      setByokNotice({ text: 'Enter your Google Gemini API key first.', isError: true });
      return;
    }
    setIsValidatingKey(true);
    setByokNotice(null);
    const res = await ByokService.validateAndSaveKey(geminiKeyInput);
    setIsValidatingKey(false);

    if (res.success && res.summary) {
      setGeminiKeyInput('');
      setShowKeyInput(false);
      setLocalSummary(res.summary);
      setByokNotice({
        text: `Gemini API key verified and stored encrypted (${res.summary.byok.maskedHint}).`,
        isError: false,
      });
      onByokUpdated?.();
    } else {
      setByokNotice({ text: res.error || 'Could not verify Gemini API key.', isError: true });
    }
  };

  const handleTestSavedKey = async () => {
    setIsTestingKey(true);
    setByokNotice(null);
    const res = await ByokService.testSavedKey();
    setIsTestingKey(false);

    if (res.summary) setLocalSummary(res.summary);
    setByokNotice({
      text: res.valid
        ? 'Connection test passed: Your saved Gemini API key is active.'
        : res.error || 'Saved Gemini API key failed Google verification.',
      isError: !res.valid,
    });
    onByokUpdated?.();
  };

  const handleDeleteSavedKey = async () => {
    setIsDeletingKey(true);
    setByokNotice(null);
    const res = await ByokService.deleteSavedKey();
    setIsDeletingKey(false);

    if (res.success) {
      if (res.summary) setLocalSummary(res.summary);
      setGeminiKeyInput('');
      setByokNotice({ text: 'Saved Gemini API key deleted cleanly.', isError: false });
      onByokUpdated?.();
    } else {
      setByokNotice({ text: res.error || 'Failed to delete key.', isError: true });
    }
  };

  useEffect(() => {
    if (profile) {
      setSettings((prev) => ({
        ...prev,
        userName: profile.fullName || prev.userName,
        email: profile.email || prev.email,
        organization: profile.organization || prev.organization,
        defaultAspectRatio: profile.defaultAspectRatio || prev.defaultAspectRatio,
        defaultWorkflow: profile.defaultWorkflow || prev.defaultWorkflow,
        defaultCaptionPreset: profile.defaultCaptionPreset || prev.defaultCaptionPreset,
        defaultLanguage: profile.defaultLanguage || prev.defaultLanguage,
      }));
    }
  }, [profile]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);

    ProjectService.saveSettings(settings);

    // If signed into Supabase, sync to profiles table
    if (user && isConfigured) {
      try {
        await supabase
          .from('profiles')
          .update({
            full_name: settings.userName,
            organization: settings.organization,
            default_aspect_ratio: settings.defaultAspectRatio,
            default_workflow: settings.defaultWorkflow,
            default_caption_preset: settings.defaultCaptionPreset,
            default_language: settings.defaultLanguage,
          })
          .eq('id', user.id);

        await refreshProfile();
      } catch (err) {
        console.warn('Failed to sync profile with Supabase:', err);
      }
    }

    setIsSaving(false);
    setIsSaved(true);
    setTimeout(() => setIsSaved(false), 3000);
  };

  const handleConfirmDeleteAccount = async () => {
    if (deleteConfirmText.trim().toUpperCase() !== 'DELETE' || isDeletingAccount) return;
    setIsDeletingAccount(true);
    setDeleteAccountError(null);
    const res = await ByokService.deleteAccount();
    setIsDeletingAccount(false);

    if (!res.success) {
      setDeleteAccountError(res.error || 'Failed to delete account.');
      return;
    }

    try {
      localStorage.removeItem('clipforge_projects_v2');
      localStorage.removeItem('clipforge_user_settings_v2');
    } catch {
      // ignore storage cleanup notice
    }
    setIsDeleteAccountOpen(false);
    setDeleteConfirmText('');
    await signOut();
  };

  const maxUploadBytes = localSummary?.entitlements?.max_upload_size_bytes || 52428800;
  const maxUploadLabel = formatFileSize(maxUploadBytes);
  const planTier = localSummary?.entitlements?.plan_tier || 'free';

  return (
    <div className="max-w-4xl mx-auto space-y-8 pb-16">
      {/* Page Header */}
      <div className="flex items-center justify-between border-b border-charcoal-800 pb-5">
        <div>
          <h1 className="text-2xl font-extrabold text-white tracking-tight">
            Settings & Backend Configuration
          </h1>
          <p className="text-xs text-charcoal-400 mt-1">
            Manage your creator studio preferences, Supabase PostgreSQL, and storage security
          </p>
        </div>

        {isSaved && (
          <div className="flex items-center gap-2 bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs px-3 py-1.5 rounded-lg animate-fadeIn">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span>Preferences saved successfully</span>
          </div>
        )}
      </div>

      <div className="space-y-8">
        {/* Section 0: BYOK Google Gemini API Key Configuration */}
        <Card className="p-6 bg-charcoal-900 border-brand-500/30 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-charcoal-800 pb-3">
            <div className="flex items-center gap-2">
              <Key className="w-4 h-4 text-brand-400" />
              <h2 className="text-sm font-bold text-white uppercase tracking-wider font-mono">
                Google Gemini API Key (BYOK)
              </h2>
            </div>

            {localSummary?.byok.configured ? (
              <span
                className={`text-[10px] font-mono uppercase px-2.5 py-0.5 rounded border font-semibold ${
                  localSummary.byok.status === 'valid'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                }`}
              >
                {localSummary.byok.status === 'valid'
                  ? `Connected (${localSummary.byok.maskedHint})`
                  : `Invalid (${localSummary.byok.maskedHint})`}
              </span>
            ) : (
              <span className="text-[10px] font-mono uppercase px-2.5 py-0.5 rounded border bg-amber-500/15 text-amber-300 border-amber-500/30 font-semibold">
                Not Configured
              </span>
            )}
          </div>

          <div className="text-xs text-charcoal-300 space-y-2 leading-relaxed">
            <p>
              ClipForge operates on a <strong>Bring Your Own Key (BYOK)</strong> model. Your Gemini API key is validated server-side against Google, encrypted at rest using <strong>AES-256-GCM</strong> tied to your account ID, and never displayed again or saved in browser storage.
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg bg-charcoal-950 border border-charcoal-800 text-[11px] text-charcoal-400">
              <span>Google API consumption and billing apply directly to your own Google AI Studio / Cloud account.</span>
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-brand-300 hover:text-brand-200 font-semibold shrink-0"
              >
                <span>Manage Gemini Keys</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>

          {localSummary?.byok.configured && (
            <div className="p-3.5 rounded-xl bg-charcoal-850 border border-charcoal-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="space-y-0.5">
                <p className="font-mono text-white font-semibold">
                  Saved Key: <span className="text-brand-300">{localSummary.byok.maskedHint}</span>{' '}
                  <span className="text-[10px] text-charcoal-400">(v{localSummary.byok.keyVersion || 1})</span>
                </p>
                <p className="text-[11px] text-charcoal-400">
                  {localSummary.byok.lastValidatedAt
                    ? `Last verified: ${new Date(localSummary.byok.lastValidatedAt).toLocaleString()}`
                    : 'Verification timestamp unavailable'}
                  {localSummary.byok.validationError ? ` • ${localSummary.byok.validationError}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  isLoading={isTestingKey}
                  disabled={!user || isDeletingKey}
                  onClick={handleTestSavedKey}
                  leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                >
                  Test Connection
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  isLoading={isDeletingKey}
                  disabled={!user || isTestingKey}
                  onClick={handleDeleteSavedKey}
                  leftIcon={<Trash2 className="w-3.5 h-3.5" />}
                >
                  Delete Key
                </Button>
              </div>
            </div>
          )}

          {byokNotice && (
            <div
              className={`p-3 rounded-lg text-xs flex items-start gap-2 ${
                byokNotice.isError
                  ? 'bg-rose-500/15 border border-rose-500/30 text-rose-300'
                  : 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-300'
              }`}
            >
              {byokNotice.isError ? (
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              )}
              <span>{byokNotice.text}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3">
            <div className="flex-1 relative">
              <Input
                label={localSummary?.byok.configured ? 'Replace Gemini API Key' : 'Enter Gemini API Key'}
                type={showKeyInput ? 'text' : 'password'}
                placeholder="AIza..."
                value={geminiKeyInput}
                onChange={(e) => setGeminiKeyInput(e.target.value)}
                disabled={!user || !isConfigured}
                helperText={!user ? 'Sign in to store your encrypted Gemini key.' : 'Never stored in browser storage.'}
              />
              <button
                type="button"
                onClick={() => setShowKeyInput((v) => !v)}
                className="absolute right-3 top-8 text-charcoal-400 hover:text-white"
                title={showKeyInput ? 'Hide input' : 'Show input'}
              >
                {showKeyInput ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <Button
              type="button"
              size="md"
              variant="primary"
              isLoading={isValidatingKey}
              disabled={!user || !isConfigured || !geminiKeyInput.trim()}
              onClick={handleSaveByokKey}
              leftIcon={<ShieldCheck className="w-4 h-4" />}
              className="sm:mb-5 shadow-glow"
            >
              {localSummary?.byok.configured ? 'Validate & Replace Key' : 'Validate & Save Key'}
            </Button>
          </div>
        </Card>

        {/* Usage & Quotas Overview */}
        {localSummary && <UsageQuotaPanel summary={localSummary} />}

      <form onSubmit={handleSave} className="space-y-8">
        {/* Section 1: Studio Profile */}
        <Card className="p-6 bg-charcoal-900 border-charcoal-800 space-y-4">
          <div className="flex items-center justify-between border-b border-charcoal-800 pb-3">
            <div className="flex items-center gap-2">
              <Settings className="w-4 h-4 text-brand-400" />
              <h2 className="text-sm font-bold text-white uppercase tracking-wider font-mono">
                Studio & Account Information
              </h2>
            </div>
            {user ? (
              <span className="text-[10px] font-mono bg-emerald-500/15 text-emerald-300 px-2 py-0.5 rounded border border-emerald-500/30">
                User ID: {user.id.slice(0, 8)}...
              </span>
            ) : (
              <span className="text-[10px] font-mono bg-charcoal-800 text-charcoal-400 px-2 py-0.5 rounded border border-charcoal-700">
                Local Sandbox Mode
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input
              label="Full Name"
              value={settings.userName}
              onChange={(e) => setSettings({ ...settings, userName: e.target.value })}
            />
            <Input
              label="Email Address"
              type="email"
              value={settings.email}
              onChange={(e) => setSettings({ ...settings, email: e.target.value })}
              disabled={Boolean(user)}
              helperText={user ? 'Email managed by Supabase Auth' : undefined}
            />
          </div>

          <Input
            label="Studio / Organization Name"
            value={settings.organization}
            onChange={(e) => setSettings({ ...settings, organization: e.target.value })}
            helperText="Appears on project exports and workspace team invites"
          />
        </Card>

        {/* Section 2: Default Video Clipping Preferences */}
        <Card className="p-6 bg-charcoal-900 border-charcoal-800 space-y-4">
          <div className="flex items-center gap-2 border-b border-charcoal-800 pb-3">
            <Zap className="w-4 h-4 text-amber-400" />
            <h2 className="text-sm font-bold text-white uppercase tracking-wider font-mono">
              Default Pipeline Preferences
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Select
              label="Default Aspect Ratio"
              value={settings.defaultAspectRatio}
              onChange={(e) =>
                setSettings({ ...settings, defaultAspectRatio: e.target.value as AspectRatio })
              }
            >
              <option value="9:16">Vertical 9:16 (Shorts, TikTok, Reels)</option>
              <option value="1:1">Square 1:1 (Feed posts)</option>
              <option value="16:9">Landscape 16:9 (Widescreen highlights)</option>
            </Select>

            <Select
              label="Default Workflow"
              value={settings.defaultWorkflow === 'auto_render' ? 'review_first' : settings.defaultWorkflow}
              onChange={(e) =>
                setSettings({ ...settings, defaultWorkflow: e.target.value as WorkflowType })
              }
            >
              <option value="review_first">Review Before Rendering (Active)</option>
              <option value="auto_render" disabled>
                Auto-Clip &amp; Full Render (Unavailable)
              </option>
            </Select>

            <Select
              label="Default Caption Style"
              value={settings.defaultCaptionPreset}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  defaultCaptionPreset: e.target.value as CaptionPresetId,
                })
              }
            >
              <option value="hormozi">Hormozi Pop (Punchy Yellow & Green)</option>
              <option value="hyper_glow">Hyper Glow (Neon Violet)</option>
              <option value="karaoke_pop">Karaoke Wave (Dynamic word bounce)</option>
              <option value="minimalist">Minimal Clean (Translucent pill)</option>
            </Select>

            <Select
              label="Default Language"
              value={settings.defaultLanguage}
              onChange={(e) => setSettings({ ...settings, defaultLanguage: e.target.value })}
            >
              <option value="English">English</option>
              <option value="Spanish">Spanish</option>
              <option value="French">French</option>
              <option value="German">German</option>
              <option value="Portuguese">Portuguese</option>
            </Select>
          </div>
        </Card>

        {/* Section 3: Supabase Backend Status & Database Schema */}
        <Card className="p-6 bg-charcoal-900 border-charcoal-800 space-y-4">
          <div className="flex items-center justify-between border-b border-charcoal-800 pb-3">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-emerald-400" />
              <h2 className="text-sm font-bold text-white uppercase tracking-wider font-mono">
                Supabase PostgreSQL & Cloud Storage
              </h2>
            </div>
            <span
              className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded border ${
                isConfigured
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                  : 'bg-amber-500/20 text-amber-300 border-amber-500/30'
              }`}
            >
              {isConfigured ? 'Connected' : 'Pending Credentials'}
            </span>
          </div>

          <div className="space-y-3 text-xs">
            {/* Supabase URL */}
            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                  <Key className="w-4 h-4" />
                </div>
                <div>
                  <p className="font-semibold text-white">Project Endpoint & Anon Key</p>
                  <p className="text-charcoal-400 text-[11px] font-mono">
                    {supabaseUrl || 'Configured via .env'}
                  </p>
                </div>
              </div>
              <span className="font-mono text-[11px] bg-charcoal-800 text-charcoal-300 px-2 py-1 rounded border border-charcoal-700">
                {isConfigured ? 'Valid Client Configuration' : 'Awaiting .env Setup'}
              </span>
            </div>

            {/* Storage Bucket */}
            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-brand-500/15 border border-brand-500/30 flex items-center justify-center text-brand-400">
                  <HardDrive className="w-4 h-4" />
                </div>
                <div>
                  <p className="font-semibold text-white">Private Storage Bucket: {STORAGE_BUCKET}</p>
                  <p className="text-charcoal-400 text-[11px]">
                    Signed upload authorization with server-side quota enforcement &amp; per-user RLS
                  </p>
                </div>
              </div>
              <span className="font-mono text-[11px] bg-emerald-950/40 text-emerald-300 px-2 py-1 rounded border border-emerald-500/30">
                {maxUploadLabel} / File ({planTier})
              </span>
            </div>

            {/* Cloud Worker Queue Status */}
            <div className="p-3.5 bg-charcoal-850 rounded-xl border border-charcoal-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
                  <Server className="w-4 h-4" />
                </div>
                <div>
                  <p className="font-semibold text-white">Background Workers Telemetry</p>
                  <p className="text-charcoal-400 text-[11px]">
                    Live heartbeat status for AI discovery and FFmpeg rendering pools
                  </p>
                </div>
              </div>
              <span
                className={`font-mono text-[11px] px-2 py-1 rounded border ${
                  localSummary?.workers?.status === 'online'
                    ? 'text-emerald-300 bg-emerald-950/40 border-emerald-500/30'
                    : localSummary?.workers?.status === 'unavailable'
                    ? 'text-rose-300 bg-rose-950/40 border-rose-500/30'
                    : 'text-charcoal-300 bg-charcoal-800 border-charcoal-700'
                }`}
              >
                {localSummary?.workers?.status === 'online'
                  ? 'Workers Online'
                  : localSummary?.workers?.status === 'unavailable'
                  ? 'Workers Unavailable'
                  : 'Status Unknown'}
              </span>
            </div>
          </div>
        </Card>

        {/* Security & Architecture Reminder */}
        <div className="p-4 rounded-xl bg-charcoal-900 border border-charcoal-800 text-xs text-charcoal-300 flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-brand-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold text-white">Row Level Security & Credential Protection</p>
            <p className="text-charcoal-400 leading-relaxed">
              Row Level Security is enabled across all tables (`profiles`, `projects`, `clips`, `worker_jobs`). Users can only query and mutate records matching their authenticated <code className="text-brand-300">auth.uid()</code>. Service-role master keys and AI tokens are never embedded into client code.
            </p>
          </div>
        </div>

        {/* Save CTA */}
        <div className="flex justify-end pt-4 border-t border-charcoal-800">
          <Button
            type="submit"
            size="lg"
            isLoading={isSaving}
            leftIcon={<Save className="w-4 h-4" />}
            className="shadow-glow"
          >
            Save Studio Preferences
          </Button>
        </div>
      </form>

      {/* Danger Zone: Self-Service Account Erasure */}
      {isConfigured && user && (
        <Card className="p-6 bg-rose-950/15 border-rose-500/30 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-rose-300 uppercase tracking-wider font-mono flex items-center gap-2">
                <Trash2 className="w-4 h-4" />
                Danger Zone — Delete Account
              </h3>
              <p className="text-xs text-charcoal-300">
                Permanently delete your account, encrypted Gemini key, projects, clips, and all videos in private storage. This action cannot be undone.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="danger"
              onClick={() => {
                setDeleteConfirmText('');
                setDeleteAccountError(null);
                setIsDeleteAccountOpen(true);
              }}
              leftIcon={<Trash2 className="w-3.5 h-3.5" />}
              className="shrink-0"
            >
              Delete Account
            </Button>
          </div>
        </Card>
      )}

      <Modal
        isOpen={isDeleteAccountOpen}
        onClose={() => !isDeletingAccount && setIsDeleteAccountOpen(false)}
        title="Permanently Delete Account?"
        description="Removes all storage files, encrypted credentials, projects, clips, and auth login."
        maxWidth="sm"
        footer={
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isDeletingAccount}
              onClick={() => setIsDeleteAccountOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              isLoading={isDeletingAccount}
              disabled={deleteConfirmText.trim().toUpperCase() !== 'DELETE' || isDeletingAccount}
              onClick={handleConfirmDeleteAccount}
              leftIcon={<Trash2 className="w-3.5 h-3.5" />}
            >
              Permanently Delete
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <p className="text-charcoal-300 leading-relaxed">
            Type <code className="font-mono text-rose-300 bg-rose-950/50 px-1.5 py-0.5 rounded">DELETE</code> to confirm permanent removal of your account and all uploaded/rendered files.
          </p>
          <Input
            label="Confirmation"
            placeholder="Type DELETE"
            value={deleteConfirmText}
            onChange={(e) => setDeleteConfirmText(e.target.value)}
          />
          {deleteAccountError && (
            <div className="p-2.5 rounded-lg bg-rose-500/15 border border-rose-500/30 text-rose-300 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{deleteAccountError}</span>
            </div>
          )}
        </div>
      </Modal>
      </div>
    </div>
  );
};
