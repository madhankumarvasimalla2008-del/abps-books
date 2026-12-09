import * as dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';

// Load .env.local if present, or provide a safe mock URL for isolated unit tests
const envLocalPath = path.resolve(process.cwd(), '.env.local');
if (fs.existsSync(envLocalPath)) {
  dotenv.config({ path: envLocalPath });
}
dotenv.config();

if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/abps_books_test';
}

// Non-secret Supabase values so client construction works where no .env.local exists (e.g. CI).
// Nothing is contacted: tests stub Supabase calls. Real values are never needed for unit tests.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://unit-test.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'unit-test-anon-key';
