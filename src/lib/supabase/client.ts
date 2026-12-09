import { createBrowserClient } from '@supabase/ssr';
import { getPublicSupabaseConfig } from '@/lib/env';

/** Browser Supabase client. Throws EnvValidationError when the public Supabase config is missing (no placeholders). */
export function createClient() {
  const { url, anonKey } = getPublicSupabaseConfig();
  return createBrowserClient(url, anonKey);
}

function createBrowserClientOrNull() {
  try {
    return createClient();
  } catch (err) {
    // Callers already handle a missing client (sign-in and password reset report an error).
    console.error(`[supabase] ${(err as Error).message}`);
    return null;
  }
}

export const supabaseBrowser = typeof window !== 'undefined' ? createBrowserClientOrNull() : null;
