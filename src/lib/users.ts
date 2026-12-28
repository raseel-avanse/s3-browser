/**
 * User management utilities
 *
 * Reads name their columns: password_hash is never part of a returned user or
 * an audit detail. Changes that can lock people out (deactivate, demote,
 * delete) and bucket transfer all lock account rows with lockAccounts(), and
 * audit entries are written after the transaction commits.
 */

import type { PoolClient } from 'pg';
import { query, transaction } from './db';
import { hashPassword } from './auth';
import { createAuditLog } from './audit';
import type { User } from './auth';
import { USER_COLUMNS, usernameExists, withUsernameLock } from './account-names';

export { USER_COLUMNS, usernameExists, withUsernameLock };

export type Role = User['role'];

/** The signed-in admin performing an action (taken from the session). */
export interface Actor {
  id: number;
  username: string;
}

/** Outcome of an account action. `status` is the HTTP status for a refusal. */
export type AccountResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; status: number; error: string; bucketCount?: number };

export type UserListEntry = User & { bucket_aliases: string[] };

export interface CreateUserInput {
  username: string;
  password: string;
  role: Role;
  createdBy?: number;
  createdByUsername?: string;
}

export interface UpdateUserInput {
  role?: Role;
  is_active?: boolean;
}

const USER_NOT_FOUND = { ok: false, status: 404, error: 'User not found' } as const;

/**
 * Lock the involved accounts and every active local admin, in ascending id
 * order. Every caller uses this one query, so they cannot deadlock each other.
 */
export async function lockAccounts(client: PoolClient, ids: number[]): Promise<User[]> {
  const result = await client.query<User>(
    `SELECT ${USER_COLUMNS} FROM users
     WHERE (role = 'admin' AND source = 'local' AND is_active = true) OR id = ANY($1::int[])
     ORDER BY id
     FOR UPDATE`,
    [ids]
  );
  return result.rows;
}

const isActiveLocalAdmin = (u: User) => u.role === 'admin' && u.source === 'local' && u.is_active;

type GuardedChange = 'role' | 'deactivate' | 'delete';

/** Reason to refuse a role change, deactivation or deletion, or null. */
function refusalFor(
  change: GuardedChange,
  target: User,
  actor: Actor,
  locked: User[],
  removesLocalAdmin: boolean
): string | null {
  if (target.id === actor.id) {
    return {
      role: 'You cannot change your own role',
      deactivate: 'You cannot deactivate your own account',
      delete: 'You cannot delete your own account',
    }[change];
  }
  if (target.username === 'admin' && change !== 'deactivate') {
    return change === 'role'
      ? 'The role of the admin account cannot be changed'
      : 'The admin account cannot be deleted';
  }
  if (
    removesLocalAdmin &&
    isActiveLocalAdmin(target) &&
    !locked.some((u) => u.id !== target.id && isActiveLocalAdmin(u))
  ) {
    return `${target.username} is the last active local admin. At least one must remain.`;
  }
  return null;
}

/**
 * Get all users, with the aliases of the active buckets each one owns
 */
export async function getAllUsers(): Promise<UserListEntry[]> {
  const result = await query<UserListEntry>(
    `SELECT ${USER_COLUMNS},
       ARRAY(SELECT b.alias FROM buckets b
             WHERE b.user_id = users.id AND b.is_active = true
             ORDER BY b.alias) AS bucket_aliases
     FROM users ORDER BY created_at DESC`
  );
  return result.rows;
}

/**
 * Get user by ID
 */
export async function getUserById(id: number): Promise<User | null> {
  const result = await query<User>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/**
 * Get user by username
 */
export async function getUserByUsername(username: string): Promise<User | null> {
  const result = await query<User>(`SELECT ${USER_COLUMNS} FROM users WHERE username = $1`, [username]);
  return result.rows[0] || null;
}

/**
 * Create a new local user. The name must be unused in any letter case.
 */
export async function createUser(input: CreateUserInput): Promise<AccountResult<{ user: User }>> {
  let user: User | null;
  try {
    const passwordHash = await hashPassword(input.password);

    user = await withUsernameLock(input.username, async (client) => {
      if (await usernameExists(client, input.username)) {
        return null;
      }
      // must_change_password = true: first login
      const result = await client.query<User>(
        `INSERT INTO users (username, password_hash, role, must_change_password)
         VALUES ($1, $2, $3, true)
         RETURNING ${USER_COLUMNS}`,
        [input.username, passwordHash, input.role]
      );
      return result.rows[0];
    });
  } catch (error) {
    console.error('Create user error:', error);
    return { ok: false, status: 500, error: 'Failed to create user' };
  }

  if (!user) {
    return { ok: false, status: 400, error: 'Username already exists' };
  }

  await createAuditLog({
    user_id: input.createdBy,
    username: input.createdByUsername,
    action: 'user.created',
    resource_type: 'user',
    resource_id: user.id.toString(),
    details: { target_username: user.username, target_role: user.role },
    status: 'success',
  });

  return { ok: true, user };
}

/**
 * Change role and/or active state under the account locks. `decide` sees the
 * locked row, so a toggle is computed from the current value.
 */
async function changeUser(
  id: number,
  actor: Actor,
  decide: (target: User) => UpdateUserInput
): Promise<AccountResult<{ user: User }>> {
  let outcome: AccountResult<{ user: User; roleChanged: boolean; activeChanged: boolean }>;
  try {
    outcome = await transaction(async (client) => {
      const locked = await lockAccounts(client, [id]);
      const target = locked.find((u) => u.id === id);
      if (!target) return USER_NOT_FOUND;

      const wanted = decide(target);
      const role = wanted.role ?? target.role;
      const isActive = wanted.is_active ?? target.is_active;
      const roleChanged = role !== target.role;
      const activeChanged = isActive !== target.is_active;

      const refusal =
        (roleChanged ? refusalFor('role', target, actor, locked, role !== 'admin') : null) ??
        (activeChanged && !isActive ? refusalFor('deactivate', target, actor, locked, true) : null);
      if (refusal) return { ok: false, status: 400, error: refusal } as const;

      if (!roleChanged && !activeChanged) {
        return { ok: true, user: target, roleChanged, activeChanged } as const;
      }

      const result = await client.query<User>(
        `UPDATE users SET role = $1, is_active = $2, updated_at = NOW() WHERE id = $3
         RETURNING ${USER_COLUMNS}`,
        [role, isActive, id]
      );

      // Deactivating ends open sessions at once; reactivating must not revive any.
      if (activeChanged) {
        await client.query('DELETE FROM sessions WHERE user_id = $1', [id]);
      }

      return { ok: true, user: result.rows[0], roleChanged, activeChanged } as const;
    });
  } catch (error) {
    console.error('Update user error:', error);
    return { ok: false, status: 500, error: 'Failed to update user' };
  }

  if (!outcome.ok) return outcome;

  const { user, roleChanged, activeChanged } = outcome;
  const audit = {
    user_id: actor.id,
    username: actor.username,
    resource_type: 'user',
    resource_id: id.toString(),
    status: 'success' as const,
  };
  if (roleChanged) {
    await createAuditLog({
      ...audit,
      action: 'user.updated',
      details: { target_username: user.username, changes: { role: user.role } },
    });
  }
  if (activeChanged) {
    await createAuditLog({
      ...audit,
      action: user.is_active ? 'user.activated' : 'user.deactivated',
      details: { target_username: user.username },
    });
  }

  return { ok: true, user };
}

/**
 * Update a user's role and/or active state
 */
export async function updateUser(
  id: number,
  input: UpdateUserInput,
  actor: Actor
): Promise<AccountResult<{ user: User }>> {
  return changeUser(id, actor, () => input);
}

/**
 * Toggle user active status
 */
export async function toggleUserStatus(id: number, actor: Actor): Promise<AccountResult<{ user: User }>> {
  return changeUser(id, actor, (target) => ({ is_active: !target.is_active }));
}

/**
 * Delete a user. Refused while the user owns active buckets. Soft-deleted
 * buckets, assignments and sessions go with the account; "assigned by" and
 * "updated by" references are emptied by the database.
 */
export async function deleteUser(id: number, actor: Actor): Promise<AccountResult> {
  let outcome: AccountResult<{ user: User }>;
  try {
    outcome = await transaction(async (client) => {
      const locked = await lockAccounts(client, [id]);
      const target = locked.find((u) => u.id === id);
      if (!target) return USER_NOT_FOUND;

      const refusal = refusalFor('delete', target, actor, locked, true);
      if (refusal) return { ok: false, status: 400, error: refusal } as const;

      // The row lock on the owner makes a concurrent transfer or bucket creation wait.
      const owned = await client.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM buckets WHERE user_id = $1 AND is_active = true',
        [id]
      );
      const bucketCount = parseInt(owned.rows[0].count, 10);
      if (bucketCount > 0) {
        return {
          ok: false,
          status: 409,
          error: `${target.username} still owns ${bucketCount} ${bucketCount === 1 ? 'bucket' : 'buckets'}. Transfer them first.`,
          bucketCount,
        } as const;
      }

      await client.query('DELETE FROM users WHERE id = $1', [id]);
      return { ok: true, user: target } as const;
    });
  } catch (error) {
    console.error('Delete user error:', error);
    return { ok: false, status: 500, error: 'Failed to delete user' };
  }

  if (!outcome.ok) return outcome;

  await createAuditLog({
    user_id: actor.id,
    username: actor.username,
    action: 'user.deleted',
    resource_type: 'user',
    resource_id: id.toString(),
    details: { target_username: outcome.user.username, target_role: outcome.user.role },
    status: 'success',
  });

  return { ok: true };
}

/**
 * Reset a local user's password (admin action) — sets must_change_password = true
 */
export async function resetUserPassword(
  id: number,
  newPassword: string,
  actor: Actor
): Promise<AccountResult> {
  let outcome: AccountResult<{ username: string }>;
  try {
    const passwordHash = await hashPassword(newPassword);

    outcome = await transaction(async (client) => {
      const result = await client.query<{ id: number; username: string }>(
        `UPDATE users
         SET password_hash = $1,
             must_change_password = true,
             last_password_change = NOW(),
             updated_at = NOW()
         WHERE id = $2 AND source = 'local'
         RETURNING id, username`,
        [passwordHash, id]
      );

      if (result.rows.length === 0) {
        const existing = await client.query('SELECT 1 FROM users WHERE id = $1', [id]);
        return existing.rows.length === 0
          ? USER_NOT_FOUND
          : ({ ok: false, status: 400, error: 'This account signs in with the company directory and has no password here' } as const);
      }

      // Invalidate all sessions for this user
      await client.query('DELETE FROM sessions WHERE user_id = $1', [id]);

      return { ok: true, username: result.rows[0].username } as const;
    });
  } catch (error) {
    console.error('Reset user password error:', error);
    return { ok: false, status: 500, error: 'Failed to reset password' };
  }

  if (!outcome.ok) return outcome;

  await createAuditLog({
    user_id: actor.id,
    username: actor.username,
    action: 'password.admin_reset',
    resource_type: 'user',
    resource_id: id.toString(),
    details: { target_username: outcome.username },
    status: 'success',
  });

  return { ok: true };
}

/**
 * Get user count by role
 */
export async function getUserCountByRole(): Promise<Record<string, number>> {
  const result = await query<{ role: string; count: string }>(
    'SELECT role, COUNT(*) as count FROM users WHERE is_active = true GROUP BY role'
  );

  const counts: Record<string, number> = {
    viewer: 0,
    uploader: 0,
    'bucket-creator': 0,
    admin: 0,
  };

  result.rows.forEach((row) => {
    counts[row.role] = parseInt(row.count, 10);
  });

  return counts;
}
