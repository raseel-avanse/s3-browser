/**
 * Admin check for API route handlers. Answers 401 / 403 instead of redirecting
 * (requireAdmin() in ./session is for pages).
 *
 *   const auth = await requireAdminApi();
 *   if (!auth.ok) return auth.response;
 */

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { validateSession, type User } from './auth';

export type AdminCheck = { ok: true; user: User } | { ok: false; response: NextResponse };

export async function requireAdminApi(): Promise<AdminCheck> {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get('session_token')?.value;

  if (!sessionToken) {
    return { ok: false, response: NextResponse.json({ error: 'Not authenticated' }, { status: 401 }) };
  }

  const user = await validateSession(sessionToken);
  if (!user) {
    return { ok: false, response: NextResponse.json({ error: 'Invalid session' }, { status: 401 }) };
  }

  if (user.role !== 'admin') {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Forbidden - Admin access required' }, { status: 403 }),
    };
  }

  return { ok: true, user };
}
