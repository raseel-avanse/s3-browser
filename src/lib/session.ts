/**
 * Server-side session utilities
 * Use these in Server Components and API routes
 *
 * A user with a pending password change is treated as not signed in unless the
 * caller passes { allowPendingPasswordChange: true }.
 */

import { cookies } from 'next/headers';
import { validateSession, type ValidateSessionOptions } from './auth';
import { redirect } from 'next/navigation';

/**
 * Get current user from session (Server Component)
 * Redirects to login if not authenticated, or to the change-password page when
 * a password change is pending
 */
export async function getCurrentUser(options?: ValidateSessionOptions) {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get('session_token')?.value;

  if (!sessionToken) {
    redirect('/login');
  }

  const user = await validateSession(sessionToken, { allowPendingPasswordChange: true });

  if (!user) {
    redirect('/login');
  }

  if (user.must_change_password && !options?.allowPendingPasswordChange) {
    redirect('/change-password');
  }

  return user;
}

/**
 * Get current user from session (optional)
 * Returns null if not authenticated instead of redirecting
 */
export async function getCurrentUserOptional(options?: ValidateSessionOptions) {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get('session_token')?.value;

  if (!sessionToken) {
    return null;
  }

  const user = await validateSession(sessionToken, options);
  return user;
}

/**
 * Require admin role
 * Redirects to home if not admin
 */
export async function requireAdmin(options?: ValidateSessionOptions) {
  const user = await getCurrentUser(options);

  if (user.role !== 'admin') {
    redirect('/');
  }

  return user;
}

/**
 * Check if password change is required
 * Redirects to change-password page if needed
 */
export async function checkPasswordChangeRequired() {
  // getCurrentUser() already sends a pending user to /change-password.
  return getCurrentUser();
}
