import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import * as schema from '../src/db/schema';

async function run() {
  const targetUrl = process.env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/abps_books_test';

  if (!targetUrl) {
    console.error('❌ ABORT: No database URL provided.');
    process.exit(1);
  }

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch (err) {
    console.error('❌ ABORT: Invalid database URL format.');
    process.exit(1);
  }

  const host = parsed.hostname.toLowerCase();
  const dbName = parsed.pathname.replace(/^\//, '');
  const port = parsed.port || '5432';
  const allowedHosts = ['localhost', '127.0.0.1', '::1'];

  // Host verification
  if (!allowedHosts.includes(host)) {
    console.error(`❌ CRITICAL SAFETY ABORT: Target host "${host}" is NOT localhost, 127.0.0.1, or ::1!`);
    console.error('Schema initialization is strictly restricted to the local Docker test container.');
    process.exit(1);
  }

  // Database name verification
  if (dbName !== 'abps_books_test') {
    console.error(`❌ CRITICAL SAFETY ABORT: Target database "${dbName}" is NOT "abps_books_test"!`);
    console.error('Schema initialization will not run against any database other than "abps_books_test".');
    process.exit(1);
  }

  // Domain safety verification
  if (targetUrl.toLowerCase().includes('supabase')) {
    console.error('❌ CRITICAL SAFETY ABORT: Target URL contains "supabase". Refusing to proceed.');
    process.exit(1);
  }

  console.log(`✅ Target verified: host="${host}", port="${port}", database="${dbName}"`);
  console.log('🔄 Connecting to local Docker PostgreSQL and applying Drizzle migrations...');

  const sql = postgres(targetUrl, { max: 1, prepare: false });
  const db = drizzle(sql, { schema });

  try {
    await migrate(db, { migrationsFolder: './drizzle/migrations' });
    console.log('✅ Migrations applied successfully to local test database.');

    // Query tables in public schema to confirm
    const tables = await sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name;
    `;
    console.log(`✅ Initialized tables in abps_books_test (${tables.length} tables):`);
    for (const t of tables) {
      console.log(`   - ${t.table_name}`);
    }
  } catch (err) {
    console.error('❌ Migration failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

run();
