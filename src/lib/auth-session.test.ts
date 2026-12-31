import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  poolQuery: vi.fn(),
  clientQuery: vi.fn(),
  audit: vi.fn(),
  compare: vi.fn(),
}));

vi.mock('./db', () => ({
  query: mocks.poolQuery,
  transaction: async (work: (client: unknown) => Promise<unknown>) => work({ query: mocks.clientQuery }),
}));
vi.mock('./audit', () => ({ createAuditLog: mocks.audit }));
vi.mock('bcrypt', () => ({ default: { compare: mocks.compare, hash: async () => 'NEW-HASH' } }));

import { authenticate, changePassword, destroySession, validateSession } from './auth';
import { resetUserPassword } from './users';

const local = { id: 4, username: 'sam', source: 'local', role: 'viewer', is_active: true, must_change_password: false };
const pending = { ...local, must_change_password: true };
const directory = { ...local, username: 'jdoe', source: 'ad', password_hash: null };

beforeEach(() => {
  mocks.row = local;
  mocks.poolQuery.mockReset().mockImplementation(async (sql: string) => ({
    rows: sql.includes('FROM users') && mocks.row ? [mocks.row] : [],
  }));
  mocks.clientQuery.mockReset().mockImplementation(async () => ({ rows: mocks.row ? [mocks.row] : [] }));
  mocks.audit.mockReset();
  mocks.compare.mockReset().mockResolvedValue(true);
});

describe('validateSession', () => {
  it('returns the account from named columns, without the password hash', async () => {
    await expect(validateSession('t')).resolves.toEqual(local);
    const sql = mocks.poolQuery.mock.calls[0][0] as string;
    expect(sql).not.toContain('password_hash');
    expect(sql).not.toContain('u.*');
    expect(sql).toContain('u.is_active = true');
  });

  it('refuses a pending password change unless the caller opts in', async () => {
    mocks.row = pending;
    await expect(validateSession('t')).resolves.toBeNull();
    await expect(validateSession('t', { allowPendingPasswordChange: false })).resolves.toBeNull();
    await expect(validateSession('t', { allowPendingPasswordChange: true })).resolves.toEqual(pending);
  });

  it('lets a pending user sign out, and audits it', async () => {
    mocks.row = pending;
    await destroySession('t');
    expect(mocks.poolQuery).toHaveBeenCalledWith('DELETE FROM sessions WHERE session_token = $1', ['t']);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'logout', user_id: 4 }));
  });
});

describe('passwords of directory accounts', () => {
  it('cannot be changed', async () => {
    mocks.row = directory;
    const result = await changePassword(4, 'old', 'Passw0rdX');
    expect(result.success).toBe(false);
    expect(result.error).toContain('directory');
    expect(mocks.clientQuery).toHaveBeenCalledTimes(1); // the read only
  });

  it('cannot be reset by an admin', async () => {
    mocks.clientQuery.mockImplementation(async (sql: string) => ({
      rows: sql.startsWith('SELECT 1') ? [{}] : [], // exists, but the local-only update matches nothing
    }));
    const result = await resetUserPassword(4, 'Passw0rdX', { id: 1, username: 'boss' });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(mocks.clientQuery.mock.calls[0][0]).toContain("source = 'local'");
    expect(mocks.clientQuery.mock.calls.some(([sql]) => String(sql).startsWith('DELETE'))).toBe(false);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('are never accepted by local sign-in', async () => {
    mocks.row = directory;
    // The local lookup asks for local accounts only, so a directory row never matches it.
    mocks.poolQuery.mockImplementation(async (sql: string) => ({
      rows: sql.includes("source = 'ad' AND") ? [{ ...directory, is_active: false }] : [],
    }));
    await expect(authenticate('jdoe', 'anything')).resolves.toEqual({ status: 'invalid' });
    expect(mocks.poolQuery.mock.calls[0][0]).toContain("source = 'local'");
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'login.failed' }));
  });
});
