import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ authenticate: vi.fn(), setCookie: vi.fn() }));

vi.mock('@/lib/auth', () => ({ authenticate: mocks.authenticate }));
vi.mock('next/headers', () => ({ cookies: async () => ({ set: mocks.setCookie }) }));

import { POST } from './route';

const post = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/auth/login', { method: 'POST', body: JSON.stringify(body) }));

const user = {
  id: 7,
  username: 'jdoe',
  role: 'viewer',
  must_change_password: false,
  source: 'ad',
  email: 'jdoe@example.com',
};

beforeEach(() => {
  mocks.authenticate.mockReset();
  mocks.setCookie.mockReset();
});

describe('POST /api/auth/login', () => {
  it('returns the same user fields as before and sets the session cookie', async () => {
    mocks.authenticate.mockResolvedValue({ status: 'success', user, session: { session_token: 'token' } });
    const response = await post({ username: 'jdoe', password: 'pw' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      user: { id: 7, username: 'jdoe', role: 'viewer', must_change_password: false },
    });
    expect(mocks.setCookie).toHaveBeenCalledWith(
      'session_token',
      'token',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax' })
    );
  });

  it.each([
    ['invalid', 401, 'Invalid username or password'],
    ['throttled', 429, 'Too many attempts, try again later'],
    ['unavailable', 503, 'Directory unavailable, try again later'],
  ])('answers %s with %i and no cookie', async (status, code, error) => {
    mocks.authenticate.mockResolvedValue({ status });
    const response = await post({ username: 'jdoe', password: 'pw' });

    expect(response.status).toBe(code);
    expect(await response.json()).toEqual({ error });
    expect(mocks.setCookie).not.toHaveBeenCalled();
  });

  it('refuses a missing or non-text username or password', async () => {
    const bodies = [
      null,
      {},
      { username: 'jdoe' },
      { username: '', password: 'pw' },
      { username: ['jdoe'], password: 'pw' },
      { username: 'jdoe', password: 1234 },
      { username: { toString: 'x' }, password: 'pw' },
    ];
    for (const body of bodies) {
      const response = await post(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(mocks.authenticate).not.toHaveBeenCalled();
  });
});
