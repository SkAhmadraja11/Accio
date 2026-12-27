import pg from 'pg';
import { config } from '../config.js';

const { Pool } = pg;

export function createPool(connectionString = config.databaseUrl): pg.Pool {
  return new Pool({ connectionString });
}

export const pool = createPool();

export async function closePool(p: pg.Pool = pool): Promise<void> {
  await p.end();
}
