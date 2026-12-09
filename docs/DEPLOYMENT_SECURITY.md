# Environment & Deployment Security

## Variables

| Variable | Exposure | Required | Read by |
| --- | --- | --- | --- |
| `DATABASE_URL` | server only | always | `src/db/client.ts` |
| `SUPABASE_SERVICE_ROLE_KEY` | server only (secret) | production | `src/server/env.ts` → `createSupabaseAdminClient` |
| `NEXT_PUBLIC_SUPABASE_URL` | browser-safe | production | `src/lib/env.ts` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | browser-safe | production | `src/lib/env.ts` |
| `NEXT_PUBLIC_SITE_URL` | browser-safe | production (https, not localhost) | `src/lib/auth-redirect.ts` |
| `DATABASE_POOL_MAX` | server only | optional | `src/db/client.ts` |
| `ORDER_*` pricing | server only | optional | see `ORDER_PRICING.md` |

- Anything prefixed `NEXT_PUBLIC_` is compiled into browser JavaScript. Never put a secret there;
  startup validation flags `NEXT_PUBLIC_*SECRET*/SERVICE_ROLE*/PASSWORD*/PRIVATE*/DATABASE_URL*`.
- `src/server/env.ts` throws if it is ever loaded in a browser.

## Fail-safe behaviour

- No placeholder URLs or keys: a missing Supabase URL/anon key makes client creation throw a named
  `EnvValidationError`. Authentication then fails closed (unauthenticated) and the error is logged.
- The admin client never falls back to the anon key; a missing service-role key is an error.
- At server start, `src/instrumentation.ts` logs every missing/invalid variable by **name and reason
  only** (errors in production, warnings in development). Values are never logged.

## Database

- `postgres.js` + Drizzle, `prepare: false` (compatible with the Supabase transaction pooler).
- Pool size per server instance: 20 in production / 5 otherwise, overridable with `DATABASE_POOL_MAX`.
  On Vercel each function instance has its own pool: use the transaction pooler (port 6543) and a
  small `DATABASE_POOL_MAX` (e.g. 1–5) to stay within the pooler's client limit.
- Migrations: `npm run db:migrate` only, staging first; never `drizzle-kit push` against production.

## Repository check (performed for this hardening pass)

- `.env*` is ignored except `.env.example`; only `.env.example` has ever been committed.
- Full history scan for JWTs, `sb_secret_` keys, private keys and password-bearing Postgres URLs:
  only template placeholders and local-development defaults (`postgres:postgres@localhost`) found.
  No credential rotation is required on account of the repository.
- `tests/env-security.test.ts` re-checks tracked files and client code on every test run.
