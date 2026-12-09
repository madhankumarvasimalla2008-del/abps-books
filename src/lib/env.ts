/**
 * Browser-safe environment configuration (NEXT_PUBLIC_* only).
 *
 * Next.js inlines NEXT_PUBLIC_* values into client bundles only for literal `process.env.NAME`
 * reads, so `publicEnvSource` reads each one explicitly. Server-only secrets live in
 * `src/server/env.ts` and must never be read here.
 *
 * Errors name the variable and the problem — never its value.
 */

export class EnvValidationError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid or missing environment configuration: ${problems.join('; ')}`);
    this.name = 'EnvValidationError';
  }
}

export type EnvSource = Record<string, string | undefined>;

export function publicEnvSource(): EnvSource {
  return {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  };
}

/** Template values copied unchanged from .env.example are treated as missing. */
const PLACEHOLDER = /placeholder|your[-_]|<[^>]*>|changeme|example\.com/i;

export function readRequired(env: EnvSource, name: string, problems: string[]): string | undefined {
  const value = env[name]?.trim();
  if (!value) {
    problems.push(`${name} is not set`);
    return undefined;
  }
  if (PLACEHOLDER.test(value)) {
    problems.push(`${name} still contains a template placeholder`);
    return undefined;
  }
  return value;
}

export function checkHttpUrl(name: string, value: string | undefined, problems: string[], requireHttps: boolean): void {
  if (!value) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${name} is not a valid URL`);
    return;
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !requireHttps)) {
    problems.push(`${name} must use ${requireHttps ? 'https' : 'http or https'}`);
  }
}

export interface PublicSupabaseConfig {
  url: string;
  anonKey: string;
}

/** Supabase URL + anon key for browser and server clients. Throws EnvValidationError instead of using placeholders. */
export function getPublicSupabaseConfig(env: EnvSource = publicEnvSource()): PublicSupabaseConfig {
  const problems: string[] = [];
  const url = readRequired(env, 'NEXT_PUBLIC_SUPABASE_URL', problems);
  const anonKey = readRequired(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY', problems);
  checkHttpUrl('NEXT_PUBLIC_SUPABASE_URL', url, problems, false);
  if (problems.length) throw new EnvValidationError(problems);
  return { url: url!, anonKey: anonKey! };
}
