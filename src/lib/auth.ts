/**
 * Authentication utilities
 */

import bcrypt from 'bcrypt';
import { query, transaction } from './db';
import { createAuditLog } from './audit';
import { createAdAccount, findAdAccount, localNameExists, refreshAdDetails } from './ad-accounts';
import { getDirectoryConfig } from './directory-settings';
import { verifyPassword } from './directory-gateway';
import { signInThrottle } from './signin-throttle';

const SALT_ROUNDS = 10;
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface User {
  id: number;
  username: string;
  source: 'local' | 'ad';
  display_name: string | null;
  email: string | null;
  role: 'viewer' | 'uploader' | 'bucket-creator' | 'admin';
  is_active: boolean;
  must_change_password: boolean;
  last_password_change: Date | null;
  created_at: Date;
  updated_at: Date;
}

// Internal type that includes password_hash for authentication
interface UserWithPassword extends User {
  password_hash: string | null; // null for directory ('ad') accounts
}

export interface ValidateSessionOptions {
  /**
   * Accept a session whose password change is still pending. Only the session
   * check, change password and sign out may set this.
   */
  allowPendingPasswordChange?: boolean;
}

export interface Session {
  id: number;
  user_id: number;
  session_token: string;
  expires_at: Date;
  created_at: Date;
}

/**
 * Outcome of a sign-in. Every reason for `invalid` looks the same to the caller;
 * the audit log records which one it was.
 */
export type SignInResult =
  | { status: 'success'; user: User; session: Session }
  | { status: 'invalid' }
  | { status: 'throttled' }
  | { status: 'unavailable' };

type FailureReason =
  | 'invalid_password'
  | 'user_not_found'
  | 'deactivated'
  | 'directory_disabled'
  | 'throttled'
  | 'unavailable';

/** One sign-in attempt, as far as the audit log needs it. */
interface Attempted {
  username: string;
  source: User['source'];
  userId?: number;
  ipAddress?: string;
  userAgent?: string;
}

/** Names and addresses are cut to their column sizes, so no entry is ever lost. */
function auditFields(attempt: Attempted) {
  return {
    user_id: attempt.userId,
    username: attempt.username.replace(/\0/g, '').slice(0, 50),
    resource_type: 'auth',
    ip_address: attempt.ipAddress?.slice(0, 45),
    user_agent: attempt.userAgent,
  };
}

/** An audit failure is logged and never changes the result. */
async function audit(entry: Parameters<typeof createAuditLog>[0]): Promise<void> {
  try {
    await createAuditLog(entry);
  } catch (error) {
    console.error('Sign-in audit error:', error);
  }
}

async function refuse(
  attempt: Attempted,
  reason: FailureReason,
  status: 'invalid' | 'throttled' | 'unavailable' = 'invalid'
): Promise<SignInResult> {
  await audit({
    ...auditFields(attempt),
    action: 'login.failed',
    details: { reason, source: attempt.source },
    status: 'failure',
  });
  return { status };
}

/** Create the session for a checked account; refused if it has been deactivated meanwhile. */
async function startSession(attempt: Attempted, user: User): Promise<SignInResult> {
  const signedIn = { ...attempt, username: user.username, userId: user.id };
  const session = await createSession(user.id);
  if (!session) return refuse(signedIn, 'deactivated');

  await audit({
    ...auditFields(signedIn),
    action: 'login.success',
    details: { session_id: session.id, source: signedIn.source },
    status: 'success',
  });
  return { status: 'success', user, session };
}

async function signInLocal(
  attempt: Attempted,
  account: UserWithPassword,
  password: string
): Promise<SignInResult> {
  const known = { ...attempt, username: account.username, userId: account.id };
  if (!account.is_active) return refuse(known, 'deactivated');

  const passwordValid = account.password_hash
    ? await bcrypt.compare(password, account.password_hash)
    : false;
  if (!passwordValid) return refuse(known, 'invalid_password');

  const { password_hash: _passwordHash, ...user } = account;
  return startSession(known, user);
}

/**
 * Whether a typed name may go to the directory. Refused: surrounding space, the
 * characters AD forbids in a name, more than 50 characters, and anything but
 * printable ASCII, so spelling variants cannot make second accounts.
 */
function maySendToDirectory(username: string): boolean {
  return (
    username.length <= 50 &&
    username === username.trim() &&
    /^[\x20-\x7e]+$/.test(username) &&
    !/["/\\[\]:;|=,+*?<>@]/.test(username)
  );
}

/** Check a name that is not a local account's against the directory. */
async function signInDirectory(attempt: Attempted, password: string): Promise<SignInResult> {
  const { username } = attempt;
  // No stored name is longer or has a NUL, and PostgreSQL refuses a NUL.
  if (username.includes('\0')) return refuse(attempt, 'user_not_found');

  const existing = await findAdAccount(username);
  if (existing) {
    const known = { ...attempt, username: existing.username, userId: existing.id };
    if (!existing.is_active) return refuse(known, 'deactivated');
  } else if (await localNameExists(username)) {
    return refuse({ ...attempt, source: 'local' }, 'user_not_found');
  }

  const wrongPassword: FailureReason = existing ? 'invalid_password' : 'user_not_found';
  if (!password || !maySendToDirectory(username)) return refuse(attempt, wrongPassword);

  // A read failure is raised: it must never look like "disabled".
  const config = await getDirectoryConfig();
  if (!config.enabled) return refuse(attempt, 'directory_disabled');

  const limit = signInThrottle.reserve(username);
  if (!limit) return refuse(attempt, 'throttled', 'throttled');

  let checked: Awaited<ReturnType<typeof verifyPassword>>;
  try {
    checked = await verifyPassword(config, username, password);
    if (checked.status === 'rejected') limit.rejected();
    if (checked.status === 'accepted') limit.accepted();
  } finally {
    limit.release();
  }

  if (checked.status === 'rejected') return refuse(attempt, wrongPassword);
  if (checked.status !== 'accepted') return refuse(attempt, 'unavailable', 'unavailable');

  let account = existing;
  let created = false;
  if (!account) {
    ({ account, created } = await createAdAccount(username, checked.details));
    // The name was taken by a local account while the password was being checked.
    if (!account) return refuse(attempt, 'user_not_found');
  }

  if (created) {
    await audit({
      ...auditFields({ ...attempt, username: account.username, userId: account.id }),
      action: 'user.auto_create',
      resource_type: 'user',
      resource_id: account.id.toString(),
      details: { target_username: account.username, target_role: account.role, source: 'ad' },
      status: 'success',
    });
  } else if (account.is_active) {
    try {
      account = await refreshAdDetails(account, checked.details);
    } catch (error) {
      console.error('Directory detail update error:', error);
    }
  }

  return startSession(attempt, account);
}

/**
 * Authenticate user with username and password. A local account is matched
 * exactly and checked only against its local password; any other name is checked
 * only against the directory.
 */
export async function authenticate(
  username: string,
  password: string,
  ipAddress?: string,
  userAgent?: string
): Promise<SignInResult> {
  try {
    const attempt: Attempted = { username, source: 'ad', ipAddress, userAgent };

    if (!username.includes('\0')) {
      const local = await query<UserWithPassword>(
        "SELECT * FROM users WHERE username = $1 AND source = 'local'",
        [username]
      );
      if (local.rows[0]) {
        return await signInLocal({ ...attempt, source: 'local' }, local.rows[0], password);
      }
    }

    return await signInDirectory(attempt, password);
  } catch (error) {
    console.error('Authentication error:', error);
    throw error;
  }
}

/**
 * Create a new session for a user. One statement reads and locks the account
 * row, so null means the account is not active (or gone) and has no session.
 */
export async function createSession(userId: number): Promise<Session | null> {
  const sessionToken = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

  const result = await query<Session>(
    `INSERT INTO sessions (user_id, session_token, expires_at)
     SELECT id, $2::varchar, $3::timestamp FROM users WHERE id = $1 AND is_active = true
     FOR SHARE
     RETURNING *`,
    [userId, sessionToken, expiresAt]
  );

  return result.rows[0] ?? null;
}

/**
 * Validate session token and return user. A user who still has to change their
 * password counts as not signed in unless the caller opts in.
 */
export async function validateSession(
  sessionToken: string,
  options?: ValidateSessionOptions
): Promise<User | null> {
  try {
    const result = await query<User>(
      `SELECT u.id, u.username, u.source, u.display_name, u.email, u.role, u.is_active,
              u.must_change_password, u.last_password_change, u.created_at, u.updated_at
       FROM users u
       JOIN sessions s ON s.user_id = u.id
       WHERE s.session_token = $1 AND s.expires_at > NOW() AND u.is_active = true`,
      [sessionToken]
    );

    const user = result.rows[0];
    if (!user) {
      return null;
    }

    if (user.must_change_password && !options?.allowPendingPasswordChange) {
      return null;
    }

    return user;
  } catch (error) {
    console.error('Session validation error:', error);
    return null;
  }
}

/**
 * Destroy a session (logout)
 */
export async function destroySession(
  sessionToken: string,
  ipAddress?: string,
  userAgent?: string
): Promise<void> {
  try {
    // Get user before deleting session
    const user = await validateSession(sessionToken, { allowPendingPasswordChange: true });

    await query('DELETE FROM sessions WHERE session_token = $1', [sessionToken]);

    if (user) {
      await createAuditLog({
        user_id: user.id,
        username: user.username,
        action: 'logout',
        resource_type: 'auth',
        ip_address: ipAddress,
        user_agent: userAgent,
        status: 'success',
      });
    }
  } catch (error) {
    console.error('Destroy session error:', error);
    throw error;
  }
}

/**
 * Clean up expired sessions
 */
export async function cleanupExpiredSessions(): Promise<number> {
  const result = await query('DELETE FROM sessions WHERE expires_at < NOW()');
  return result.rowCount || 0;
}

/**
 * Change user password
 */
export async function changePassword(
  userId: number,
  oldPassword: string,
  newPassword: string,
  ipAddress?: string,
  userAgent?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    return await transaction(async (client) => {
      // Get current user
      const userResult = await client.query<UserWithPassword>(
        'SELECT * FROM users WHERE id = $1',
        [userId]
      );

      if (userResult.rows.length === 0) {
        return { success: false, error: 'User not found' };
      }

      const user = userResult.rows[0];

      if (user.source === 'ad' || !user.password_hash) {
        return { success: false, error: 'Your password is managed by your company directory' };
      }

      // Verify old password (unless it's first login)
      if (!user.must_change_password) {
        const passwordValid = await bcrypt.compare(oldPassword, user.password_hash);
        if (!passwordValid) {
          await createAuditLog({
            user_id: userId,
            username: user.username,
            action: 'password.change.failed',
            resource_type: 'auth',
            details: { reason: 'invalid_old_password' },
            ip_address: ipAddress,
            user_agent: userAgent,
            status: 'failure',
          });
          return { success: false, error: 'Current password is incorrect' };
        }
      }

      // Hash new password
      const newPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

      // Update password
      await client.query(
        `UPDATE users 
         SET password_hash = $1, 
             must_change_password = false,
             last_password_change = NOW(),
             updated_at = NOW()
         WHERE id = $2`,
        [newPasswordHash, userId]
      );

      // Invalidate all existing sessions except current one
      await client.query(
        'DELETE FROM sessions WHERE user_id = $1',
        [userId]
      );

      await createAuditLog({
        user_id: userId,
        username: user.username,
        action: 'password.changed',
        resource_type: 'auth',
        details: { forced: user.must_change_password },
        ip_address: ipAddress,
        user_agent: userAgent,
        status: 'success',
      });

      return { success: true };
    });
  } catch (error) {
    console.error('Change password error:', error);
    return { success: false, error: 'Failed to change password' };
  }
}

/**
 * Force password change for a user (admin action)
 */
export async function forcePasswordChange(
  userId: number,
  adminId: number,
  adminUsername: string
): Promise<boolean> {
  try {
    // Directory accounts have no local password, so none can be forced.
    const updated = await query<{ username: string }>(
      `UPDATE users SET must_change_password = true
       WHERE id = $1 AND source = 'local'
       RETURNING username`,
      [userId]
    );
    if (updated.rows.length === 0) {
      return false;
    }
    const targetUsername = updated.rows[0].username;

    await createAuditLog({
      user_id: adminId,
      username: adminUsername,
      action: 'password.force_change',
      resource_type: 'user',
      resource_id: userId.toString(),
      details: { target_user: targetUsername },
      status: 'success',
    });

    return true;
  } catch (error) {
    console.error('Force password change error:', error);
    return false;
  }
}

/**
 * Generate a secure session token
 */
function generateSessionToken(): string {
  const crypto = require('crypto');
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Hash a password
 */
export async function hashPassword(password: string): Promise<string> {
  return await bcrypt.hash(password, SALT_ROUNDS);
}

/**
 * Validate password strength
 */
export function validatePasswordStrength(password: string): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (password.length < 8) {
    errors.push('Password must be at least 8 characters long');
  }

  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter');
  }

  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter');
  }

  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one number');
  }

  // Optional: require special characters
  // if (!/[!@#$%^&*(),.?":{}|<>]/.test(password)) {
  //   errors.push('Password must contain at least one special character');
  // }

  return {
    valid: errors.length === 0,
    errors,
  };
}
