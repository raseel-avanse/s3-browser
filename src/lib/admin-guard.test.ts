import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  token: 'session' as string | null,
  user: null as null | { id: number; username: string; role: string },
  validate: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => (mocks.token ? { value: mocks.token } : undefined) }),
}));
vi.mock('./auth', () => ({ validateSession: mocks.validate }));

import { requireAdminApi } from './admin-guard';

async function status() {
  const result = await requireAdminApi();
  return result.ok ? 200 : result.response.status;
}

beforeEach(() => {
  mocks.token = 'session';
  mocks.user = { id: 1, username: 'boss', role: 'admin' };
  mocks.validate.mockReset().mockImplementation(async () => mocks.user);
});

describe('requireAdminApi', () => {
  it('returns the signed-in admin', async () => {
    await expect(requireAdminApi()).resolves.toEqual({ ok: true, user: mocks.user });
  });

  it('answers 401 without a session cookie', async () => {
    mocks.token = null;
    expect(await status()).toBe(401);
    expect(mocks.validate).not.toHaveBeenCalled();
  });

  it('answers 401 for a session that is not accepted', async () => {
    mocks.user = null;
    expect(await status()).toBe(401);
  });

  it.each(['viewer', 'uploader', 'bucket-creator'])('answers 403 to a %s', async (role) => {
    mocks.user = { id: 2, username: 'u', role };
    expect(await status()).toBe(403);
  });

  it('never opts in to pending password changes', async () => {
    await requireAdminApi();
    expect(mocks.validate).toHaveBeenCalledWith('session');
  });
});
