/**
 * Runs once per server instance at startup: reports missing or invalid environment configuration
 * (variable names and reasons only — never values). Requests that need a missing value still fail
 * closed where it is used (Supabase clients, database client), so this only makes the cause visible.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { validateServerEnvironment } = await import('./server/env');
  const { errors, warnings } = validateServerEnvironment();
  for (const problem of errors) console.error(`[env] ${problem}`);
  if (warnings.length) console.warn(`[env] Not configured (optional in development): ${warnings.join('; ')}`);
}
