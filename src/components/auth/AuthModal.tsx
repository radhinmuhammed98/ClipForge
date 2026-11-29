import React, { useState, useEffect } from 'react';
import { Modal } from '../common/Modal';
import { Input } from '../common/Input';
import { Button } from '../common/Button';
import { useAuth } from '../../contexts/AuthContext';
import { Lock, Mail, User, AlertCircle, CheckCircle2, ShieldCheck, Sparkles, RefreshCw } from 'lucide-react';

export interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialMode?: 'signin' | 'signup' | 'forgot' | 'recovery';
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  initialMode = 'signin',
}) => {
  const {
    signIn,
    signUp,
    requestPasswordReset,
    updatePassword,
    resendVerificationEmail,
    clearPasswordRecovery,
    isPasswordRecovery,
    isConfigured,
  } = useAuth();
  const [mode, setMode] = useState<'signin' | 'signup' | 'forgot' | 'recovery'>(
    isPasswordRecovery ? 'recovery' : initialMode
  );
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [needsVerificationEmail, setNeedsVerificationEmail] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isPasswordRecovery) {
      setMode('recovery');
    } else if (isOpen) {
      setMode(initialMode);
    }
  }, [isPasswordRecovery, isOpen, initialMode]);

  const handleClose = () => {
    clearPasswordRecovery();
    setErrorMsg(null);
    setSuccessMsg(null);
    setNeedsVerificationEmail(null);
    onClose();
  };

  const handleResendVerification = async () => {
    if (!needsVerificationEmail || resending) return;
    setResending(true);
    setErrorMsg(null);
    const res = await resendVerificationEmail(needsVerificationEmail);
    setResending(false);
    if (res.success) {
      setSuccessMsg(`Verification link re-sent to ${needsVerificationEmail}. Check your inbox.`);
    } else {
      setErrorMsg(res.error || 'Could not re-send verification email.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    if (mode === 'forgot') {
      if (!email) {
        setErrorMsg('Please enter your account email address.');
        return;
      }
      setLoading(true);
      try {
        const res = await requestPasswordReset(email);
        if (res.success) {
          setSuccessMsg('Password reset link sent! Check your email to set a new password.');
        } else {
          setErrorMsg(res.error || 'Failed to request password reset.');
        }
      } finally {
        setLoading(false);
      }
      return;
    }

    if (mode === 'recovery') {
      if (password.length < 6) {
        setErrorMsg('New password must be at least 6 characters long.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Passwords do not match.');
        return;
      }
      setLoading(true);
      try {
        const res = await updatePassword(password);
        if (res.success) {
          setSuccessMsg('Password updated cleanly. Redirecting into ClipForge...');
          setTimeout(() => handleClose(), 900);
        } else {
          setErrorMsg(res.error || 'Failed to update password.');
        }
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!email || !password) {
      setErrorMsg('Please enter both email and password.');
      return;
    }

    if (password.length < 6) {
      setErrorMsg('Password must be at least 6 characters long.');
      return;
    }

    setLoading(true);

    try {
      if (mode === 'signup') {
        const res = await signUp(email, password, fullName);
        if (res.success) {
          if (res.requiresConfirmation) {
            setNeedsVerificationEmail(email);
            setSuccessMsg('Account registered! Please verify your email via the link sent to your inbox before signing in.');
          } else {
            setSuccessMsg('Account created! Next step: add your personal Gemini API key in Settings.');
            setTimeout(() => {
              handleClose();
            }, 1000);
          }
        } else {
          setErrorMsg(res.error || 'Failed to create account.');
        }
      } else {
        const res = await signIn(email, password);
        if (res.success) {
          setSuccessMsg('Signed in successfully.');
          setTimeout(() => {
            handleClose();
          }, 700);
        } else {
          setErrorMsg(res.error || 'Invalid email or password.');
        }
      }
    } finally {
      setLoading(false);
    }
  };

  const modalTitle =
    mode === 'recovery'
      ? 'Set New Password'
      : mode === 'forgot'
      ? 'Reset Your Password'
      : mode === 'signin'
      ? 'Sign in to ClipForge'
      : 'Create Free ClipForge BYOK Account';

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title={modalTitle}
      description="Multi-tenant cloud workspace backed by Supabase Auth & encrypted BYOK Gemini keys"
      maxWidth="sm"
    >
      <div className="space-y-4 text-xs">
        {!isConfigured && (
          <div className="p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-xl text-amber-300 space-y-1">
            <div className="flex items-center gap-1.5 font-semibold text-white">
              <AlertCircle className="w-4 h-4 text-amber-400" />
              <span>Supabase Not Configured in .env</span>
            </div>
            <p className="text-[11px] text-amber-200/80 leading-relaxed">
              Add your <code className="bg-charcoal-900 px-1 py-0.5 rounded text-amber-300">VITE_SUPABASE_URL</code> and{' '}
              <code className="bg-charcoal-900 px-1 py-0.5 rounded text-amber-300">VITE_SUPABASE_ANON_KEY</code> to enable live cloud authentication.
            </p>
          </div>
        )}

        {(mode === 'signin' || mode === 'signup') && (
          <div className="flex p-1 bg-charcoal-950 rounded-lg border border-charcoal-800">
            <button
              type="button"
              onClick={() => {
                setMode('signin');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
              className={`flex-1 py-2 text-xs font-semibold rounded-md transition-all ${
                mode === 'signin'
                  ? 'bg-charcoal-800 text-white shadow-sm text-brand-300'
                  : 'text-charcoal-400 hover:text-white'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('signup');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
              className={`flex-1 py-2 text-xs font-semibold rounded-md transition-all ${
                mode === 'signup'
                  ? 'bg-charcoal-800 text-white shadow-sm text-brand-300'
                  : 'text-charcoal-400 hover:text-white'
              }`}
            >
              Create Account
            </button>
          </div>
        )}

        {errorMsg && (
          <div className="p-3 rounded-lg bg-rose-500/15 border border-rose-500/30 text-rose-300 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {successMsg && (
          <div className="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 space-y-2">
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>{successMsg}</span>
            </div>
            {needsVerificationEmail && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                isLoading={resending}
                onClick={handleResendVerification}
                leftIcon={<RefreshCw className="w-3 h-3" />}
              >
                Resend Verification Email
              </Button>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          {mode === 'signup' && (
            <Input
              label="Full Name"
              type="text"
              placeholder="e.g. Alex Vance"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              leftIcon={<User className="w-4 h-4" />}
            />
          )}

          {mode !== 'recovery' && (
            <Input
              label="Email Address"
              type="email"
              placeholder="you@domain.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              leftIcon={<Mail className="w-4 h-4" />}
              required
            />
          )}

          {mode !== 'forgot' && (
            <Input
              label={mode === 'recovery' ? 'New Password' : 'Password'}
              type="password"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              leftIcon={<Lock className="w-4 h-4" />}
              helperText="Minimum 6 characters"
              required
            />
          )}

          {mode === 'recovery' && (
            <Input
              label="Confirm New Password"
              type="password"
              placeholder="••••••••"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              leftIcon={<Lock className="w-4 h-4" />}
              required
            />
          )}

          {mode === 'signin' && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setMode('forgot');
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                className="text-[11px] text-brand-400 hover:text-brand-300 transition-colors"
              >
                Forgot password?
              </button>
            </div>
          )}

          {mode === 'forgot' && (
            <div className="flex justify-start">
              <button
                type="button"
                onClick={() => {
                  setMode('signin');
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                className="text-[11px] text-charcoal-400 hover:text-white transition-colors"
              >
                &larr; Back to Sign In
              </button>
            </div>
          )}

          <div className="pt-1">
            <Button
              type="submit"
              variant="primary"
              size="md"
              isLoading={loading}
              className="w-full shadow-glow"
              rightIcon={<Sparkles className="w-4 h-4" />}
            >
              {mode === 'recovery'
                ? 'Update Password'
                : mode === 'forgot'
                ? 'Send Password Reset Link'
                : mode === 'signin'
                ? 'Sign In'
                : 'Create Free Account'}
            </Button>
          </div>
        </form>

        <div className="p-3 rounded-lg bg-charcoal-950/60 border border-charcoal-800 text-[11px] text-charcoal-400 flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-brand-400 shrink-0 mt-0.5" />
          <span>
            Strict RLS isolation ensures your videos, clips, usage counters, and encrypted Gemini API keys belong exclusively to your account.
          </span>
        </div>
      </div>
    </Modal>
  );
};
