import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { config } from '../config.js';
import { hashPassword } from '../auth.js';
import { pool } from './pool.js';

export async function seed(db: pg.Pool = pool, cfg = config): Promise<void> {
  if (cfg.adminEmail && cfg.adminPassword) {
    const email = cfg.adminEmail.trim().toLowerCase();
    const existing = await db.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rowCount === 0) {
      const passwordHash = hashPassword(cfg.adminPassword);
      await db.query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, 'admin')
         ON CONFLICT (email) DO NOTHING`,
        [email, passwordHash, cfg.adminName || 'Admin'],
      );
    }
  }

  await db.query(
    `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, cycle_num, overs_per_innings)
     VALUES ($1, $2, $3, $4, 'live', $5, 1, $6)
     ON CONFLICT (id) DO NOTHING`,
    ['demo', 'IND vs AUS', 'IND', 'AUS', randomUUID(), cfg.simOversPerInnings || 20],
  );
}
