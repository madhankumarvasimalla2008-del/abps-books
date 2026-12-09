import './setup';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EnvValidationError, getPublicSupabaseConfig } from '../src/lib/env';
import { getDatabasePoolMax, getServiceRoleKey, validateServerEnvironment } from '../src/server/env';
import { createSupabaseAdminClient, setSupabaseAdminClientFactory } from '../src/lib/supabase/server';

/** Prompt 6 — environment validation, fail-safe configuration and secret-handling regressions. */

const SECRET = 'sk-test-0123456789-should-never-be-printed';
const VALID_PROD = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:dbpass@db.internal:6543/postgres',
  NEXT_PUBLIC_SUPABASE_URL: 'https://abcdefgh.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-value-1234567890',
  SUPABASE_SERVICE_ROLE_KEY: SECRET,
  NEXT_PUBLIC_SITE_URL: 'https://shop.test',
};

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

const ROOT = process.cwd();
const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });

describe('Prompt 6: environment & secret handling', () => {
  describe('public (browser-safe) Supabase config', () => {
    it('returns the configured URL and anon key', () => {
      assert.deepEqual(getPublicSupabaseConfig(VALID_PROD), { url: VALID_PROD.NEXT_PUBLIC_SUPABASE_URL, anonKey: VALID_PROD.NEXT_PUBLIC_SUPABASE_ANON_KEY });
    });

    it('missing values throw a clear error instead of falling back to placeholders', () => {
      assert.throws(() => getPublicSupabaseConfig({}), (e: unknown) => {
        assert.ok(e instanceof EnvValidationError);
        assert.match(e.message, /NEXT_PUBLIC_SUPABASE_URL is not set/);
        assert.match(e.message, /NEXT_PUBLIC_SUPABASE_ANON_KEY is not set/);
        return true;
      });
    });

    it('template placeholders and malformed URLs are rejected', () => {
      assert.match(
        messageOf(() => getPublicSupabaseConfig({ NEXT_PUBLIC_SUPABASE_URL: 'https://your-project.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'x' })),
        /template placeholder/
      );
      assert.match(messageOf(() => getPublicSupabaseConfig({ NEXT_PUBLIC_SUPABASE_URL: 'not a url', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'x' })), /not a valid URL/);
    });
  });

  describe('server-only secrets', () => {
    it('service-role key is required and never replaced by the anon key', () => {
      assert.equal(getServiceRoleKey(VALID_PROD), SECRET);
      assert.throws(() => getServiceRoleKey({ ...VALID_PROD, SUPABASE_SERVICE_ROLE_KEY: undefined }), EnvValidationError);
      const sameAsAnon = messageOf(() => getServiceRoleKey({ ...VALID_PROD, SUPABASE_SERVICE_ROLE_KEY: VALID_PROD.NEXT_PUBLIC_SUPABASE_ANON_KEY }));
      assert.match(sameAsAnon, /not the anon key/);
      assert.ok(!sameAsAnon.includes(VALID_PROD.NEXT_PUBLIC_SUPABASE_ANON_KEY), 'error must not echo the value');
    });

    it('createSupabaseAdminClient fails without the service-role key (no anon-key downgrade)', () => {
      const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const savedUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const savedAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      try {
        setSupabaseAdminClientFactory(null);
        process.env.NEXT_PUBLIC_SUPABASE_URL = VALID_PROD.NEXT_PUBLIC_SUPABASE_URL;
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = VALID_PROD.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        assert.throws(() => createSupabaseAdminClient(), /SUPABASE_SERVICE_ROLE_KEY is not set/);
      } finally {
        const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
        restore('SUPABASE_SERVICE_ROLE_KEY', saved);
        restore('NEXT_PUBLIC_SUPABASE_URL', savedUrl);
        restore('NEXT_PUBLIC_SUPABASE_ANON_KEY', savedAnon);
      }
    });
  });

  describe('deployment validation', () => {
    it('a complete production configuration passes', () => {
      assert.deepEqual(validateServerEnvironment(VALID_PROD), { errors: [], warnings: [] });
    });

    it('production reports every missing required variable by name only', () => {
      const { errors } = validateServerEnvironment({ NODE_ENV: 'production' });
      for (const name of ['DATABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SITE_URL']) {
        assert.ok(errors.some((e) => e.startsWith(name)), `${name} reported`);
      }
    });

    it('production rejects localhost/http site URLs and non-postgres database URLs', () => {
      const { errors } = validateServerEnvironment({
        ...VALID_PROD,
        NEXT_PUBLIC_SITE_URL: 'http://localhost:3000',
        DATABASE_URL: 'mysql://x',
      });
      assert.ok(errors.some((e) => /NEXT_PUBLIC_SITE_URL must use https/.test(e)));
      assert.ok(errors.some((e) => /must not point to localhost/.test(e)));
      assert.ok(errors.some((e) => /DATABASE_URL must be a postgres/.test(e)));
    });

    it('flags secrets exposed through NEXT_PUBLIC_ variables', () => {
      const { errors } = validateServerEnvironment({ ...VALID_PROD, NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: SECRET });
      assert.ok(errors.some((e) => /NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY looks like a secret/.test(e)));
    });

    it('development only requires DATABASE_URL; the rest are warnings', () => {
      const result = validateServerEnvironment({ NODE_ENV: 'development', DATABASE_URL: 'postgresql://localhost/dev' });
      assert.deepEqual(result.errors, []);
      assert.ok(result.warnings.length >= 4);
    });

    it('never includes any variable value in its output', () => {
      const env = { ...VALID_PROD, NEXT_PUBLIC_SITE_URL: 'http://localhost:9', NEXT_PUBLIC_DB_SECRET: SECRET, DATABASE_URL: 'mysql://user:dbpass@h' };
      const out = JSON.stringify(validateServerEnvironment(env));
      for (const v of [SECRET, 'dbpass', VALID_PROD.NEXT_PUBLIC_SUPABASE_ANON_KEY]) assert.ok(!out.includes(v), `value leaked: ${v.slice(0, 3)}…`);
    });

    it('database pool size is bounded and overridable', () => {
      assert.equal(getDatabasePoolMax({ NODE_ENV: 'production' }), 20);
      assert.equal(getDatabasePoolMax({}), 5);
      assert.equal(getDatabasePoolMax({ DATABASE_POOL_MAX: '3' }), 3);
      assert.throws(() => getDatabasePoolMax({ DATABASE_POOL_MAX: '0' }), EnvValidationError);
      assert.throws(() => getDatabasePoolMax({ DATABASE_POOL_MAX: 'lots' }), EnvValidationError);
    });
  });

  describe('source & repository regressions', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
        const p = path.join(dir, d.name);
        return d.isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(d.name) ? [p] : [];
      });
    const sources = walk(path.join(ROOT, 'src'));

    it('client components never reference the service-role key or server-only modules', () => {
      const offenders = sources.filter((f) => {
        const text = fs.readFileSync(f, 'utf8');
        if (!/^\s*['"]use client['"]/.test(text)) return false;
        return /SUPABASE_SERVICE_ROLE_KEY|@\/server\/env|@\/lib\/supabase\/server|@\/db['/]/.test(text);
      });
      assert.deepEqual(offenders.map((f) => path.relative(ROOT, f)), []);
    });

    it('browser-safe modules never read server-only variables', () => {
      for (const f of ['src/lib/env.ts', 'src/lib/supabase/client.ts']) {
        const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
        assert.ok(!/process\.env\.(SUPABASE_SERVICE_ROLE_KEY|DATABASE_URL)/.test(text), f);
      }
    });

    it('no placeholder credential fallbacks remain in application code', () => {
      const offenders = sources.filter((f) => /placeholder-project\.supabase\.co|placeholder-anon-key|'placeholder-key'/.test(fs.readFileSync(f, 'utf8')));
      assert.deepEqual(offenders.map((f) => path.relative(ROOT, f)), []);
    });

    it('.env files are git-ignored and only .env.example is tracked', () => {
      for (const f of ['.env', '.env.local', '.env.production', '.env.development.local']) {
        assert.doesNotThrow(() => git('check-ignore', '-q', f), `${f} must be ignored`);
      }
      const tracked = git('ls-files').split('\n').filter((f) => /(^|\/)\.env/.test(f));
      assert.deepEqual(tracked, ['.env.example']);
    });

    it('tracked files contain no credential-shaped values (names reported, values never printed)', () => {
      const patterns = [
        /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/, // JWT (Supabase anon/service keys)
        /sb_secret_[A-Za-z0-9_-]{16,}/,
        /postgres(ql)?:\/\/[^:@/\s'"]+:[^@\s'"]{6,}@(?!localhost|127\.0\.0\.1)[^\s'"]+/, // non-local DB URL with password
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      ];
      const files = git('ls-files').split('\n').filter((f) => f && !/(^|\/)tests\/env-security\.test\.ts$/.test(f) && !/\.(png|jpe?g|gif|ico|webp|woff2?|svg|pdf)$/i.test(f));
      const offenders = files.filter((f) => {
        const full = path.join(ROOT, f);
        if (!fs.existsSync(full) || fs.statSync(full).size > 2_000_000) return false;
        const text = fs.readFileSync(full, 'utf8');
        return patterns.some((p) => p.test(text));
      });
      assert.deepEqual(offenders, []);
    });
  });
});
