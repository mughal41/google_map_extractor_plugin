import { readFileSync } from 'node:fs';
import pg from 'pg';

export type Tx = pg.PoolClient;

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function createPool(connectionString: string): pg.Pool {
  // The daily limit resets at midnight in the hub's own time zone.
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pool = new pg.Pool({ connectionString, max: 10, options: `-c timezone=${timezone}` });
  // PostgreSQL restarts now and then, for example for an update. Without listeners a lost connection would end the
  // process; with them only a query running at that moment fails, and the next one connects again.
  pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
  pool.on('connect', (client) => { client.on('error', () => undefined); });
  return pool;
}

export async function migrate(pool: pg.Pool): Promise<void> {
  await pool.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
}

export async function transaction<T>(pool: pg.Pool, run: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('begin');
    const result = await run(tx);
    await tx.query('commit');
    return result;
  } catch (error) {
    await tx.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }
}
