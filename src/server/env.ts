import { EnvSource, EnvValidationError, checkHttpUrl, readRequired } from '@/lib/env';

/**
 * Server-only environment configuration. Holds secrets (service-role key, database URL):
 * never import this from client components. The runtime guard below turns an accidental
 * browser import into an immediate, obvious failure instead of a silent leak attempt.
 *
 * Errors and logs name variables and problems only — never values.
 */
if (typeof window !== 'undefined') {
  throw new Error('src/server/env.ts is server-only and must not be imported in browser code.');
}

const isProduction = (env: EnvSource) => env.NODE_ENV === 'production';

/** Supabase service-role key. No fallback: a missing key is an error, never a downgrade to the anon key. */
export function getServiceRoleKey(env: EnvSource = process.env): string {
  const problems: string[] = [];
  const key = readRequired(env, 'SUPABASE_SERVICE_ROLE_KEY', problems);
  if (key && key === env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim()) {
    problems.push('SUPABASE_SERVICE_ROLE_KEY must be the service-role key, not the anon key');
  }
  if (problems.length) throw new EnvValidationError(problems);
  return key!;
}

/**
 * Validates the full deployment configuration. Reports names + reasons, never values.
 * In production every variable is required (`errors`); in development only DATABASE_URL is, and the
 * rest are `warnings` (the app can run on local data with development identity headers).
 */
export function validateServerEnvironment(env: EnvSource = process.env): { errors: string[]; warnings: string[] } {
  const prod = isProduction(env);
  const problems: string[] = [];
  const warnings: string[] = [];

  const databaseUrl = readRequired(env, 'DATABASE_URL', problems);
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
    problems.push('DATABASE_URL must be a postgres:// or postgresql:// connection string');
  }

  const sink = prod ? problems : warnings;
  const supabaseUrl = readRequired(env, 'NEXT_PUBLIC_SUPABASE_URL', sink);
  checkHttpUrl('NEXT_PUBLIC_SUPABASE_URL', supabaseUrl, sink, prod);
  readRequired(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY', sink);
  try {
    getServiceRoleKey(env);
  } catch (err) {
    sink.push(...(err as EnvValidationError).problems);
  }
  const siteUrl = readRequired(env, 'NEXT_PUBLIC_SITE_URL', sink);
  checkHttpUrl('NEXT_PUBLIC_SITE_URL', siteUrl, sink, prod);
  if (prod && siteUrl && /localhost|127\.0\.0\.1/.test(siteUrl)) {
    problems.push('NEXT_PUBLIC_SITE_URL must not point to localhost in production');
  }

  // NEXT_PUBLIC_* values are shipped to every browser: a secret there is already exposed.
  for (const name of Object.keys(env)) {
    if (/^NEXT_PUBLIC_.*(SERVICE_ROLE|SECRET|PASSWORD|PRIVATE|DATABASE_URL)/i.test(name) && env[name]) {
      problems.push(`${name} looks like a secret but is exposed to the browser (NEXT_PUBLIC_ prefix); remove it and rotate the value`);
    }
  }

  return { errors: problems, warnings };
}

/** Postgres pool size per server instance. Optional override via DATABASE_POOL_MAX. */
export function getDatabasePoolMax(env: EnvSource = process.env): number {
  const raw = env.DATABASE_POOL_MAX?.trim();
  if (!raw) return isProduction(env) ? 20 : 5;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new EnvValidationError(['DATABASE_POOL_MAX must be an integer between 1 and 100']);
  }
  return n;
}
