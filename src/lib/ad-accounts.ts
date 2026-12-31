/**
 * Directory ('ad') accounts as sign-in needs them: find, create at first
 * sign-in and refresh the details. Server only. Must not import auth.ts or
 * users.ts at run time (auth.ts imports this module).
 */

import { query } from './db';
import { USER_COLUMNS, usernameExists, withUsernameLock } from './account-names';
import type { User } from './auth';
import type { DirectoryUserDetails } from './directory-gateway';

const FIND_AD_ACCOUNT = `SELECT ${USER_COLUMNS} FROM users WHERE source = 'ad' AND lower(username) = lower($1)`;

/** The directory account with this name in any letter case, active or not. */
export async function findAdAccount(username: string): Promise<User | null> {
  const result = await query<User>(FIND_AD_ACCOUNT, [username]);
  return result.rows[0] ?? null;
}

/** Whether a local account has this name in any letter case. */
export async function localNameExists(username: string): Promise<boolean> {
  const result = await query(
    "SELECT 1 FROM users WHERE source = 'local' AND lower(username) = lower($1) LIMIT 1",
    [username]
  );
  return result.rows.length > 0;
}

/**
 * Create a `viewer` directory account with no password, under the name lock. If
 * the name is taken by now, nothing is created and `account` is the directory
 * account holding it (which may be deactivated), or null when a local one does.
 */
export async function createAdAccount(
  username: string,
  details: DirectoryUserDetails = {}
): Promise<{ account: User | null; created: boolean }> {
  return withUsernameLock(username, async (client) => {
    if (await usernameExists(client, username)) {
      const existing = await client.query<User>(FIND_AD_ACCOUNT, [username]);
      return { account: existing.rows[0] ?? null, created: false };
    }
    const result = await client.query<User>(
      `INSERT INTO users (username, password_hash, role, source, must_change_password, display_name, email)
       VALUES ($1, NULL, 'viewer', 'ad', false, $2, $3)
       RETURNING ${USER_COLUMNS}`,
      [username, details.displayName || null, details.email || null]
    );
    return { account: result.rows[0], created: true };
  });
}

/**
 * Store each detail the directory returned; an absent or empty one keeps the
 * stored value. Returns the account as it now stands.
 */
export async function refreshAdDetails(account: User, details: DirectoryUserDetails = {}): Promise<User> {
  const displayName = details.displayName || null;
  const email = details.email || null;
  if (!displayName && !email) return account;

  const result = await query<User>(
    `UPDATE users SET display_name = COALESCE($1, display_name), email = COALESCE($2, email), updated_at = NOW()
     WHERE id = $3 AND source = 'ad'
     RETURNING ${USER_COLUMNS}`,
    [displayName, email, account.id]
  );
  return result.rows[0] ?? account;
}
