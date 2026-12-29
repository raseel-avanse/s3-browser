import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  clientQuery: vi.fn(),
  /** Transactions run one after another, as they do under the name lock. */
  queue: Promise.resolve() as Promise<unknown>,
}));

vi.mock('./db', () => ({
  query: mocks.query,
  transaction: (work: (client: unknown) => Promise<unknown>) => {
    const run = mocks.queue.then(() => work({ query: mocks.clientQuery }));
    mocks.queue = run.catch(() => {});
    return run;
  },
}));

import { createAdAccount, findAdAccount, localNameExists, refreshAdDetails } from './ad-accounts';
import type { User } from './auth';

let users: Record<string, any>[];

const sameName = (row: Record<string, any>, name: string) => row.username.toLowerCase() === name.toLowerCase();

async function fakeDb(sql: string, params: any[] = []) {
  if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
  if (sql.startsWith('INSERT INTO users')) {
    const row = {
      id: users.length + 1,
      username: params[0],
      source: 'ad',
      role: 'viewer',
      is_active: true,
      display_name: params[1],
      email: params[2],
    };
    users.push(row);
    return { rows: [row] };
  }
  if (sql.startsWith('UPDATE users')) {
    const row = users.find((u) => u.id === params[2])!;
    row.display_name = params[0] ?? row.display_name;
    row.email = params[1] ?? row.email;
    return { rows: [{ ...row }] };
  }
  const source = sql.includes("source = 'ad'") ? 'ad' : sql.includes("source = 'local'") ? 'local' : null;
  return { rows: users.filter((u) => sameName(u, params[0]) && (!source || u.source === source)) };
}

const account = (over: Record<string, unknown> = {}) => ({
  id: 1,
  username: 'JSmith',
  source: 'ad',
  role: 'uploader',
  is_active: true,
  display_name: 'Jo Smith',
  email: 'jo@example.com',
  ...over,
});

beforeEach(() => {
  users = [];
  mocks.queue = Promise.resolve();
  mocks.query.mockReset().mockImplementation(fakeDb);
  mocks.clientQuery.mockReset().mockImplementation(fakeDb);
});

describe('finding accounts', () => {
  it('finds a directory account in any letter case, deactivated or not', async () => {
    users = [account({ is_active: false })];
    await expect(findAdAccount('jsmith')).resolves.toMatchObject({ id: 1, is_active: false });
    expect(mocks.query.mock.calls[0][0]).not.toContain('password_hash');
  });

  it('keeps local and directory names apart', async () => {
    users = [account({ source: 'local', username: 'Sam' })];
    await expect(findAdAccount('sam')).resolves.toBeNull();
    await expect(localNameExists('SAM')).resolves.toBe(true);
    await expect(localNameExists('other')).resolves.toBe(false);
  });
});

describe('createAdAccount', () => {
  it('creates a viewer with no password, under the name lock', async () => {
    const result = await createAdAccount('jsmith', { displayName: 'Jo Smith' });
    expect(result).toMatchObject({ created: true, account: { role: 'viewer', source: 'ad', email: null } });
    expect(mocks.clientQuery.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    const [sql, params] = mocks.clientQuery.mock.calls.find(([s]) => String(s).startsWith('INSERT'))!;
    expect(sql).toContain("NULL, 'viewer', 'ad'");
    expect(params).toEqual(['jsmith', 'Jo Smith', null]);
  });

  it('creates one account for simultaneous first sign-ins', async () => {
    const results = await Promise.all([createAdAccount('jsmith'), createAdAccount('JSmith')]);
    expect(users).toHaveLength(1);
    expect(results.map((r) => r.created)).toEqual([true, false]);
    expect(results[1].account?.id).toBe(results[0].account?.id);
  });

  it('never takes over a local account with that name', async () => {
    users = [account({ source: 'local' })];
    await expect(createAdAccount('jsmith')).resolves.toEqual({ account: null, created: false });
    expect(users).toHaveLength(1);
  });
});

describe('refreshAdDetails', () => {
  it('stores the returned details', async () => {
    users = [account()];
    const updated = await refreshAdDetails(users[0] as User, { displayName: 'Joanna Smith', email: 'j@x.com' });
    expect(updated).toMatchObject({ display_name: 'Joanna Smith', email: 'j@x.com' });
  });

  it('keeps the stored value for an empty or absent detail', async () => {
    users = [account()];
    const updated = await refreshAdDetails(users[0] as User, { displayName: '', email: 'new@example.com' });
    expect(updated).toMatchObject({ display_name: 'Jo Smith', email: 'new@example.com' });
  });

  it('writes nothing when there are no details', async () => {
    const current = account() as unknown as User;
    await expect(refreshAdDetails(current)).resolves.toBe(current);
    await expect(refreshAdDetails(current, { displayName: '', email: '' })).resolves.toBe(current);
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
