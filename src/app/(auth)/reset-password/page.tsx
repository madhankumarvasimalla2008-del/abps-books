'use client';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { BookOpen, Lock, Eye, EyeOff, ArrowLeft, CheckCircle2, AlertCircle, ShieldCheck, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { useAuth } from '@/context/AuthContext';
import { supabaseBrowser } from '@/lib/supabase/client';
import { getErrorMessage } from '@/lib/errors';

function formatResetPasswordError(message: string): string {
  const lower = (message || '').toLowerCase();
  if (lower.includes('different') || lower.includes('same password') || lower.includes('same_password')) {
    return 'Choose a password different from your current password.';
  }
  if (
    lower.includes('session missing') ||
    lower.includes('auth session missing') ||
    lower.includes('jwt') ||
    lower.includes('expired') ||
    lower.includes('invalid link')
  ) {
    return 'Your password reset link has expired or is invalid. Please request a new reset link.';
  }
  if (lower.includes('at least 8') || lower.includes('weak_password')) {
    return 'Password does not meet security requirements (minimum 8 characters).';
  }
  return message || 'Failed to update password. Please try again.';
}

export default function ResetPasswordPage() {
  const { updatePassword } = useAuth();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [status, setStatus] = useState<'checking' | 'ready' | 'invalid' | 'success'>('checking');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const isSubmittingRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    let recoveryTimeout: NodeJS.Timeout | null = null;

    // 1. Check for explicit error or code in URL hash and search query
    let hashError: string | null = null;
    let hashErrorCode: string | null = null;
    let hashErrorDesc: string | null = null;
    let queryCode: string | null = null;

    if (typeof window !== 'undefined') {
      if (window.location.hash) {
        const hashParams = new URLSearchParams(window.location.hash.substring(1));
        hashError = hashParams.get('error');
        hashErrorCode = hashParams.get('error_code');
        hashErrorDesc = hashParams.get('error_description');
      }
      if (window.location.search) {
        const searchParams = new URLSearchParams(window.location.search);
        hashError = hashError || searchParams.get('error');
        hashErrorCode = hashErrorCode || searchParams.get('error_code');
        hashErrorDesc = hashErrorDesc || searchParams.get('error_description');
        queryCode = searchParams.get('code');
      }
    }

    if (hashError || hashErrorCode || hashErrorDesc) {
      if (isMountedRef.current) {
        let cleanMsg = hashErrorDesc
          ? decodeURIComponent(hashErrorDesc.replace(/\+/g, ' '))
          : 'Password reset link is invalid or has expired.';
        if (
          hashErrorCode === 'otp_expired' ||
          cleanMsg.toLowerCase().includes('expired') ||
          cleanMsg.toLowerCase().includes('invalid')
        ) {
          cleanMsg = 'Your password reset link has expired or has already been used. Please request a new reset link.';
        }
        setErrorMessage(cleanMsg);
        setStatus('invalid');
      }
      return () => {
        isMountedRef.current = false;
      };
    }

    const client = supabaseBrowser;
    if (!client) {
      // In test/demo environment without Supabase credentials, allow ready state
      if (isMountedRef.current) {
        setStatus('ready');
      }
      return () => {
        isMountedRef.current = false;
      };
    }

    // 2. If a PKCE 'code' is present in URL (e.g. email link opened in fresh browser tab), exchange it server/client
    if (queryCode) {
      client.auth
        .exchangeCodeForSession(queryCode)
        .then(({ data, error: exchangeError }) => {
          if (!isMountedRef.current) return;
          if (exchangeError) {
            setErrorMessage(
              'Your password reset link has expired or has already been used. Please request a new reset link.'
            );
            setStatus('invalid');
          } else if (data?.session) {
            setStatus('ready');
            setErrorMessage(null);
          }
        })
        .catch(() => {
          if (isMountedRef.current) {
            setErrorMessage(
              'Your password reset link has expired or has already been used. Please request a new reset link.'
            );
            setStatus('invalid');
          }
        });
    }

    // 3. Listen for PASSWORD_RECOVERY or SIGNED_IN event
    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((event, session) => {
      if (!isMountedRef.current) return;
      if (event === 'PASSWORD_RECOVERY' || (session && event === 'SIGNED_IN')) {
        setStatus('ready');
        setErrorMessage(null);
      }
    });

    // 4. Check current session if no query code is currently in flight
    if (!queryCode) {
      client.auth.getSession().then(({ data: { session }, error }) => {
        if (!isMountedRef.current) return;
        if (error) {
          setErrorMessage('Your password reset link has expired or has already been used. Please request a new reset link.');
          setStatus('invalid');
          return;
        }
        if (session) {
          setStatus('ready');
        }
      });
    }

    // 5. Bounded fallback: Guarantee deterministic resolution from 'checking' within 3000ms
    recoveryTimeout = setTimeout(async () => {
      if (!isMountedRef.current) return;
      try {
        const { data: { session } } = await client.auth.getSession();
        if (isMountedRef.current) {
          if (session) {
            setStatus('ready');
          } else {
            setStatus((current) => {
              if (current === 'checking') {
                setErrorMessage('Your password reset link has expired or has already been used. Please request a new reset link.');
                return 'invalid';
              }
              return current;
            });
          }
        }
      } catch {
        if (isMountedRef.current) {
          setStatus((current) => {
            if (current === 'checking') {
              setErrorMessage('Your password reset link has expired or has already been used. Please request a new reset link.');
              return 'invalid';
            }
            return current;
          });
        }
      }
    }, 3000);

    return () => {
      isMountedRef.current = false;
      if (recoveryTimeout) {
        clearTimeout(recoveryTimeout);
      }
      subscription.unsubscribe();
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Guard against duplicate submissions and overlapping in-flight requests
    if (isSubmittingRef.current || isLoading) return;

    if (password.length < 8) {
      setErrorMessage('Password must be at least 8 characters long');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMessage('Passwords do not match');
      return;
    }
    setErrorMessage(null);
    setIsLoading(true);
    isSubmittingRef.current = true;

    try {
      const client = supabaseBrowser;
      if (client) {
        console.log('[ResetPassword] Submitting password update request...');

        // 1. Pre-flight active recovery session verification
        const { data: sessionData, error: sessionError } = await client.auth.getSession();
        if (sessionError || !sessionData?.session) {
          console.warn('[ResetPassword] No active Supabase session found before password update', {
            hasSessionError: Boolean(sessionError),
          });
          if (isMountedRef.current) {
            setErrorMessage(
              'No active recovery session found. Your password reset link may have expired or already been used. Please request a new reset link.'
            );
          }
          return;
        }

        console.log('[ResetPassword] Active recovery session verified. Executing updateUser...');

        // 2. Direct single-flight updateUser call without artificial Promise.race timeout
        const { error } = await client.auth.updateUser({ password });

        if (error) {
          console.warn('[ResetPassword] Supabase updateUser returned error:', error.message);
          if (isMountedRef.current) {
            setErrorMessage(formatResetPasswordError(error.message));
            setStatus('ready');
          }
          return;
        }

        console.log('[ResetPassword] Password successfully updated in Supabase Auth.');
        if (isMountedRef.current) {
          setStatus('success');
        }
      } else {
        // Mock / demo environment fallback
        const res = await updatePassword(password);
        if (isMountedRef.current) {
          if (res.error) {
            setErrorMessage(formatResetPasswordError(res.error));
            setStatus('ready');
          } else {
            setStatus('success');
          }
        }
      }
    } catch (err) {
      const message = getErrorMessage(err);
      console.error('[ResetPassword] Unexpected error during password update:', message || 'Unknown error');
      if (isMountedRef.current) {
        setErrorMessage(
          message
            ? formatResetPasswordError(message)
            : 'An unexpected error occurred while updating your password. Please try again.'
        );
        setStatus('ready');
      }
    } finally {
      isSubmittingRef.current = false;
      if (isMountedRef.current) {
        setIsLoading(false);
      }
    }
  };

  return (
    <div className="min-h-screen bg-[#F7FCFD] flex flex-col justify-center py-12 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md text-center">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-[#023859] text-white shadow-sm mb-3">
          <BookOpen className="w-6 h-6" />
        </div>
        <h2 className="text-2xl font-serif font-bold tracking-tight text-[#011C40]">Create New Password</h2>
        <p className="mt-1 text-xs text-[#26658C]">
          Set your updated secure access password
        </p>
      </div>

      <div className="mt-6 sm:mx-auto sm:w-full sm:max-w-md px-4 sm:px-0">
        <div className="bg-white py-8 px-6 shadow-xs rounded-2xl sm:px-10 border border-[#D4EBF0]">
          {/* STATE: CHECKING SESSION / RECOVERY TOKEN */}
          {status === 'checking' && (
            <div className="text-center py-8 space-y-3">
              <Loader2 className="w-8 h-8 text-[#023859] animate-spin mx-auto" />
              <p className="text-sm font-medium text-[#011C40]">Verifying password reset link...</p>
              <p className="text-xs text-[#537D99]">Please wait while we validate your recovery session.</p>
            </div>
          )}

          {/* STATE: INVALID OR EXPIRED LINK */}
          {status === 'invalid' && (
            <div className="text-center py-4 space-y-4">
              <div className="w-12 h-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto">
                <AlertCircle className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#011C40]">Reset Link Invalid or Expired</h3>
                <p className="mt-1.5 text-xs text-[#26658C]">
                  {errorMessage || 'This password reset link is invalid, has already been used, or has expired.'}
                </p>
              </div>
              <div className="pt-2 space-y-2">
                <Link
                  href="/forgot-password"
                  className="w-full inline-flex items-center justify-center font-medium rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 select-none cursor-pointer bg-[#023859] text-white hover:bg-[#011C40] active:bg-[#00132C] focus-visible:ring-[#023859] shadow-xs text-xs px-4 py-2 min-h-[40px] gap-2"
                >
                  Request New Reset Link
                </Link>
                <Link
                  href="/login"
                  className="w-full inline-flex items-center justify-center font-medium rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 select-none cursor-pointer border border-[#D4EBF0] text-[#011C40] bg-white hover:bg-[#F7FCFD] hover:border-[#54ACBF] active:bg-[#EFF8FA] focus-visible:ring-[#023859] shadow-xs text-xs px-4 py-2 min-h-[40px] gap-2"
                >
                  Return to Login
                </Link>
              </div>
            </div>
          )}

          {/* STATE: SUCCESS */}
          {status === 'success' && (
            <div className="text-center py-4 space-y-4">
              <div className="w-12 h-12 rounded-full bg-[#EBF7FA] text-[#023859] flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#011C40]">Password Updated Successfully</h3>
                <p className="mt-1.5 text-xs text-[#26658C]">
                  Your credentials have been securely updated. You can now sign in to your account.
                </p>
              </div>
              <div className="pt-2 space-y-2">
                <Link
                  href="/login?redirect=/admin"
                  className="w-full inline-flex items-center justify-center font-medium rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 select-none cursor-pointer bg-[#023859] text-white hover:bg-[#011C40] active:bg-[#00132C] focus-visible:ring-[#023859] shadow-xs text-xs px-4 py-2 min-h-[40px] gap-2"
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>Proceed to Admin Login</span>
                </Link>
                <Link
                  href="/login"
                  className="w-full inline-flex items-center justify-center font-medium rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 select-none cursor-pointer border border-[#D4EBF0] text-[#011C40] bg-white hover:bg-[#F7FCFD] hover:border-[#54ACBF] active:bg-[#EFF8FA] focus-visible:ring-[#023859] shadow-xs text-xs px-4 py-2 min-h-[40px] gap-2"
                >
                  <span>Sign In to Store Portal</span>
                </Link>
              </div>
            </div>
          )}

          {/* STATE: READY TO RESET */}
          {status === 'ready' && (
            <>
              {errorMessage && (
                <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 flex items-start gap-2.5 text-xs text-red-700">
                  <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <span>{errorMessage}</span>
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-4">
                <Input
                  label="New Password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  placeholder="Minimum 8 characters"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  leftIcon={<Lock className="w-4 h-4" />}
                  rightElement={
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="text-[#537D99] hover:text-[#011C40] focus:outline-none p-1 cursor-pointer"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      title={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  }
                />
                <Input
                  label="Confirm New Password"
                  type={showConfirmPassword ? 'text' : 'password'}
                  required
                  placeholder="Re-enter password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  leftIcon={<Lock className="w-4 h-4" />}
                  rightElement={
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                      className="text-[#537D99] hover:text-[#011C40] focus:outline-none p-1 cursor-pointer"
                      aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                      title={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                    >
                      {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  }
                />

                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  isLoading={isLoading}
                  className="w-full text-xs"
                >
                  Update Password
                </Button>
              </form>

              <div className="mt-6 border-t border-[#E8F4F7] pt-4 text-center">
                <Link
                  href="/login"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#26658C] hover:text-[#011C40]"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back to Login
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
