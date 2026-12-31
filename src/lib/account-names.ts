/**
 * The name lock and account columns shared by user management and directory
 * sign-in. Kept apart from users.ts, which imports auth.ts, so that sign-in can
 * use them without an import loop.
 */

import type { PoolClient } from 'pg';
import { transaction } from './db';

export const USER_COLUMNS =
  'id, username, source, display_name, email, role, is_active, must_change_password, last_password_change, created_at, updated_at';

/**
 * Run `work` in one transaction that holds a lock on the lower-cased username,
 * so two creations of the same name (in any letter case) cannot both pass the
 * existence check. The lock is released on commit or rollback.
 */
export async function withUsernameLock<T>(
  username: string,
  work: (client: PoolClient) => Promise<T>
): Promise<T> {
  return transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext(lower($1)))', [username]);
    return work(client);
  });
}

/** Whether any account, of either source, already uses this name (ignoring case). */
export async function usernameExists(client: PoolClient, username: string): Promise<boolean> {
  const result = await client.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [
    username,
  ]);
  return result.rows.length > 0;
}
