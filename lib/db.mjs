// The one PostgreSQL connection (DATABASE_URL from scalperv2/.env, db polybot, sslmode=require).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL) process.loadEnvFile(path.join(ROOT, '.env'));

export const sql = postgres(process.env.DATABASE_URL, { max: 3, connect_timeout: 15, idle_timeout: 30, onnotice: () => {} });
export const closeDb = () => sql.end({ timeout: 5 });
