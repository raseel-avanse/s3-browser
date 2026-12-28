import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  statements: [] as { sql: string; params?: unknown[] }[],
  accounts: [] as Record<string, unknown>[],
  nameTaken: false,
  ownedBuckets: 0,
  audit: vi.fn(),
  poolQuery: vi.fn(),
}));

function respond(sql: string, params?: unknown[]): { rows: Row[] } {
  mocks.statements.push({ sql, params });
  if (sql.includes('FOR UPDATE')) {
    const ids = params![0] as number[];
    const rows = mocks.accounts
      .filter((a) => (a.role === 'admin' && a.source === 'local' && a.is_active) || ids.includes(a.id as number))
      .sort((a, b) => (a.id as number) - (b.id as number));
    return { rows };
  }
  if (sql.startsWith('SELECT 1 FROM users WHERE lower')) return { rows: mocks.nameTaken ? [{}] : [] };
  if (sql.includes('FROM buckets WHERE user_id')) return { rows: [{ count: String(mocks.ownedBuckets) }] };
  if (sql.startsWith('INSERT INTO users')) return { rows: [account(9, { username: params![0], role: params![2] })] };
  if (sql.startsWith('UPDATE users SET role')) {
    const current = mocks.accounts.find((a) => a.id === params![2])!;
    return { rows: [{ ...current, role: params![0], is_active: params![1] }] };
  }
  return { rows: [] };
}

vi.mock('./db', () => ({
  query: mocks.poolQuery,
  transaction: async (work: (client: unknown) => Promise<unknown>) => {
    mocks.events.push('begin');
    const result = await work({ query: async (sql: string, params?: unknown[]) => respond(sql, params) });
    mocks.events.push('commit');
    return result;
  },
}));
vi.mock('./audit', () => ({
  createAuditLog: async (entry: unknown) => {
    mocks.events.push('audit');
    mocks.audit(entry);
  },
}));
vi.mock('./auth', () => ({ hashPassword: async () => 'HASHED-SECRET' }));

import { createUser, deleteUser, getAllUsers, getUserById, toggleUserStatus, updateUser } from './users';

function account(id: number, over: Row = {}): Row {
  return { id, username: `user${id}`, source: 'local', role: 'viewer', is_active: true, ...over };
}

const actor = { id: 1, username: 'boss' };
const wrote = () => mocks.statements.filter((s) => /^\s*(INSERT|UPDATE|DELETE)/.test(s.sql));

beforeEach(() => {
  mocks.events = [];
  mocks.statements = [];
  mocks.accounts = [account(1, { username: 'boss', role: 'admin' }), account(5)];
  mocks.nameTaken = false;
  mocks.ownedBuckets = 0;
  mocks.audit.mockReset();
  mocks.poolQuery.mockReset().mockResolvedValue({ rows: [] });
});

describe('account reads', () => {
  it('name their columns and never select the password hash', async () => {
    await getAllUsers();
    await getUserById(5);
    for (const [sql] of mocks.poolQuery.mock.calls) {
      expect(sql).toContain('source, display_name, email');
      expect(sql).not.toContain('password_hash');
      expect(sql).not.toMatch(/SELECT\s+\*/);
    }
    expect(mocks.poolQuery).toHaveBeenCalledTimes(2);
  });
});

describe('createUser', () => {
  it('refuses a name already used in any letter case, under the name lock', async () => {
    mocks.nameTaken = true;
    const result = await createUser({ username: 'JSmith', password: 'Passw0rdX', role: 'viewer' });
    expect(result).toEqual({ ok: false, status: 400, error: 'Username already exists' });
    expect(mocks.statements[0].sql).toContain('pg_advisory_xact_lock(hashtext(lower($1)))');
    expect(mocks.statements[0].params).toEqual(['JSmith']);
    expect(wrote()).toHaveLength(0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('audits after the commit, without password or hash', async () => {
    const result = await createUser({ username: 'jsmith', password: 'Passw0rdX', role: 'uploader' });
    expect(result.ok).toBe(true);
    expect(mocks.events).toEqual(['begin', 'commit', 'audit']);
    const recorded = JSON.stringify([result, mocks.audit.mock.calls]);
    expect(recorded).not.toContain('Passw0rdX');
    expect(recorded).not.toContain('HASHED-SECRET');
  });
});

describe('lifecycle guards', () => {
  it('deactivates and removes sessions in one locked transaction', async () => {
    const result = await toggleUserStatus(5, actor);
    expect(result.ok).toBe(true);
    expect(mocks.statements[0].sql).toMatch(/ORDER BY id\s+FOR UPDATE/);
    expect(wrote().map((s) => s.sql)).toEqual([
      expect.stringContaining('UPDATE users SET role'),
      'DELETE FROM sessions WHERE user_id = $1',
    ]);
    expect(mocks.events).toEqual(['begin', 'commit', 'audit']);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.deactivated' }));
  });

  it('keeps the last active local admin, even when a directory admin asks', async () => {
    mocks.accounts = [account(1, { role: 'admin' }), account(2, { role: 'admin', source: 'ad' })];
    const adAdmin = { id: 2, username: 'user2' };
    for (const result of [
      await toggleUserStatus(1, adAdmin),
      await updateUser(1, { role: 'viewer' }, adAdmin),
      await deleteUser(1, adAdmin),
    ]) {
      expect(result).toMatchObject({ ok: false, status: 400 });
      expect((result as { error: string }).error).toContain('last active local admin');
    }
    expect(wrote()).toHaveLength(0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('refuses actions on yourself and role change or deletion of "admin"', async () => {
    mocks.accounts = [account(1, { role: 'admin' }), account(3, { username: 'admin', role: 'admin' })];
    expect(await updateUser(1, { role: 'viewer' }, actor)).toMatchObject({ ok: false, status: 400 });
    expect(await toggleUserStatus(1, actor)).toMatchObject({ ok: false, status: 400 });
    expect(await deleteUser(1, actor)).toMatchObject({ ok: false, status: 400 });
    expect(await updateUser(3, { role: 'viewer' }, actor)).toMatchObject({ ok: false, status: 400 });
    expect(await deleteUser(3, actor)).toMatchObject({ ok: false, status: 400 });
    expect(wrote()).toHaveLength(0);
    // Deactivating "admin" is allowed while another local admin remains.
    expect(await toggleUserStatus(3, actor)).toMatchObject({ ok: true });
  });
});

describe('deleteUser', () => {
  it('is refused while the user owns active buckets, with the count', async () => {
    mocks.ownedBuckets = 2;
    const result = await deleteUser(5, actor);
    expect(result).toEqual({
      ok: false,
      status: 409,
      bucketCount: 2,
      error: 'user5 still owns 2 buckets. Transfer them first.',
    });
    expect(wrote()).toHaveLength(0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('deletes and records the username after the commit', async () => {
    expect(await deleteUser(5, actor)).toEqual({ ok: true });
    expect(wrote().map((s) => s.sql)).toEqual(['DELETE FROM users WHERE id = $1']);
    expect(mocks.events).toEqual(['begin', 'commit', 'audit']);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'user.deleted', details: { target_username: 'user5', target_role: 'viewer' } })
    );
  });
});
