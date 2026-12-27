import pg from 'pg';
import { config } from '../config.js';

const { Pool } = pg;

export function createPool(connectionString = config.databaseUrl): pg.Pool {
  const needsSsl =
    /supabase\.(co|com)/i.test(connectionString) ||
    /sslmode=require/i.test(connectionString);
  return new Pool({
    connectionString,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
}

export const pool = createPool();

export async function closePool(p: pg.Pool = pool): Promise<void> {
  await p.end();
}
