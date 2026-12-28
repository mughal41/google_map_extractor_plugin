import { readFileSync } from 'node:fs';
import pg from 'pg';

export type Tx = pg.PoolClient;

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function createPool(connectionString: string): pg.Pool {
  // The daily limit resets at midnight in the hub's own time zone.
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return new pg.Pool({ connectionString, max: 10, options: `-c timezone=${timezone}` });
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
