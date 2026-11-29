import React, { createContext, useContext, useEffect, useState, useMemo } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured } from '../services/supabase';
import { UserProfile } from '../types';

interface AuthContextType {
  user: User | null;
  session: Session | null;
  profile: UserProfile | null;
  isLoading: boolean;
  isConfigured: boolean;
  isPasswordRecovery: boolean;
  error: string | null;
  signIn: (email: string, password: string) => Promise<{ success: boolean; error?: string }>;
  signUp: (
    email: string,
    password: string,
    fullName?: string
  ) => Promise<{ success: boolean; error?: string; requiresConfirmation?: boolean }>;
  requestPasswordReset: (email: string) => Promise<{ success: boolean; error?: string }>;
  updatePassword: (newPassword: string) => Promise<{ success: boolean; error?: string }>;
  resendVerificationEmail: (email: string) => Promise<{ success: boolean; error?: string }>;
  clearPasswordRecovery: () => void;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Fallback demo profile for offline / pre-configuration exploration
const DEMO_USER_ID = 'demo-user-00000000-0000-0000-0000-000000000001';
const DEMO_PROFILE: UserProfile = {
  id: DEMO_USER_ID,
  email: 'alex@creatorfoundry.io',
  fullName: 'Alex Vance',
  organization: 'Creator Foundry Studio',
  defaultAspectRatio: '9:16',
  defaultWorkflow: 'review_first',
  defaultCaptionPreset: 'hormozi',
  defaultLanguage: 'English',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configured = useMemo(() => isSupabaseConfigured(), []);

  const fetchProfile = async (userId: string, email: string): Promise<UserProfile | null> => {
    if (!configured) return DEMO_PROFILE;

    try {
      const { data, error: profileErr } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (profileErr) {
        console.warn('[ClipForge Auth] Could not fetch profile from table:', profileErr.message);
        return {
          id: userId,
          email,
          fullName: email.split('@')[0],
          defaultAspectRatio: '9:16',
          defaultWorkflow: 'review_first',
          defaultCaptionPreset: 'hormozi',
          defaultLanguage: 'English',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }

      if (data) {
        return {
          id: data.id,
          email: data.email,
          fullName: data.full_name,
          organization: data.organization,
          avatarUrl: data.avatar_url,
          defaultAspectRatio: data.default_aspect_ratio || '9:16',
          defaultWorkflow: data.default_workflow || 'review_first',
          defaultCaptionPreset: data.default_caption_preset || 'hormozi',
          defaultLanguage: data.default_language || 'English',
          createdAt: data.created_at,
          updatedAt: data.updated_at,
        };
      }
    } catch (e) {
      console.error('[ClipForge Auth] Unexpected error fetching profile:', e);
    }

    return null;
  };

  useEffect(() => {
    if (!configured) {
      // Offline / Unconfigured fallback: set initial demo profile so user can test UI
      setProfile(DEMO_PROFILE);
      setIsLoading(false);
      return;
    }

    // 1. Initial session check
    supabase.auth.getSession().then(({ data: { session: initSession } }) => {
      setSession(initSession);
      setUser(initSession?.user ?? null);
      setIsLoading(false);
    });

    // 2. Auth state subscription (MUST remain synchronous: awaiting supabase.from() inside onAuthStateChange deadlocks GoTrueClient initializePromise)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (event === 'PASSWORD_RECOVERY') {
        setIsPasswordRecovery(true);
      }
      setSession(newSession);
      setUser(newSession?.user ?? null);
      if (!newSession?.user) {
        setProfile(null);
      }
      setIsLoading(false);
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [configured]);

  // Fetch user profile cleanly outside of GoTrueClient's auth lock
  useEffect(() => {
    if (!configured) return;
    if (!user?.id) {
      setProfile(null);
      return;
    }

    let isMounted = true;
    fetchProfile(user.id, user.email || '').then((p) => {
      if (isMounted) setProfile(p);
    });

    return () => {
      isMounted = false;
    };
  }, [user?.id, user?.email, configured]);

  const signIn = async (email: string, password: string) => {
    setError(null);
    if (!configured) {
      return {
        success: false,
        error: 'Supabase credentials are not configured in .env. Please configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
      };
    }

    try {
      const { data, error: signInErr } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (signInErr) {
        setError(signInErr.message);
        return { success: false, error: signInErr.message };
      }

      if (data.user) {
        setUser(data.user);
        setSession(data.session);
        const p = await fetchProfile(data.user.id, data.user.email || '');
        setProfile(p);
      }

      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown login error';
      setError(msg);
      return { success: false, error: msg };
    }
  };

  const signUp = async (email: string, password: string, fullName?: string) => {
    setError(null);
    if (!configured) {
      return {
        success: false,
        error: 'Supabase credentials are not configured in .env. Please configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
      };
    }

    try {
      const { data, error: signUpErr } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            full_name: fullName || email.split('@')[0],
          },
        },
      });

      if (signUpErr) {
        setError(signUpErr.message);
        return { success: false, error: signUpErr.message };
      }

      if (data.user && data.session) {
        setUser(data.user);
        setSession(data.session);
        const p = await fetchProfile(data.user.id, data.user.email || '');
        setProfile(p);
        return { success: true, requiresConfirmation: false };
      }

      if (data.user && !data.session) {
        return { success: true, requiresConfirmation: true };
      }

      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown registration error';
      setError(msg);
      return { success: false, error: msg };
    }
  };

  const requestPasswordReset = async (email: string) => {
    setError(null);
    if (!configured) {
      return { success: false, error: 'Supabase Auth is not configured.' };
    }
    try {
      const redirectTo = typeof window !== 'undefined' ? window.location.origin : undefined;
      const { error: resetErr } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
      if (resetErr) return { success: false, error: resetErr.message };
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Password reset failed' };
    }
  };

  const updatePassword = async (newPassword: string) => {
    setError(null);
    if (!configured) {
      return { success: false, error: 'Supabase Auth is not configured.' };
    }
    try {
      const { error: updErr } = await supabase.auth.updateUser({ password: newPassword });
      if (updErr) return { success: false, error: updErr.message };
      setIsPasswordRecovery(false);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Could not update password' };
    }
  };

  const resendVerificationEmail = async (email: string) => {
    if (!configured) return { success: false, error: 'Supabase Auth is not configured.' };
    try {
      const { error: resendErr } = await supabase.auth.resend({ type: 'signup', email });
      if (resendErr) return { success: false, error: resendErr.message };
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Failed to resend confirmation email' };
    }
  };

  const clearPasswordRecovery = () => setIsPasswordRecovery(false);

  const signOut = async () => {
    if (configured) {
      await supabase.auth.signOut();
    }
    setUser(null);
    setSession(null);
    setIsPasswordRecovery(false);
    setProfile(configured ? null : DEMO_PROFILE);
  };

  const refreshProfile = async () => {
    if (user) {
      const p = await fetchProfile(user.id, user.email || '');
      setProfile(p);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        profile,
        isLoading,
        isConfigured: configured,
        isPasswordRecovery,
        error,
        signIn,
        signUp,
        requestPasswordReset,
        updatePassword,
        resendVerificationEmail,
        clearPasswordRecovery,
        signOut,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
