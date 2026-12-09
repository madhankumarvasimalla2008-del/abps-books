import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import { getDatabasePoolMax } from '../server/env';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL is required for the database client.');
}

// Disable prefetch as it is not supported for "Transaction" pool mode if using PgBouncer / Supabase transaction pooler
export const client = postgres(connectionString, {
  prepare: false,
  // ponytail: per-instance pool; on serverless use the Supabase transaction pooler (port 6543) and a small DATABASE_POOL_MAX.
  max: getDatabasePoolMax(),
});

export const db = drizzle(client, { schema });

export type Database = typeof db;
