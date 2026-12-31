import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  statements: [] as { sql: string; params?: unknown[] }[],
  accounts: [] as Record<string, unknown>[],
  bucketIds: [] as number[],
  failOnDelete: false,
  events: [] as string[],
  audit: vi.fn(),
}));

function respond(sql: string, params?: unknown[]): { rows: Row[] } {
  mocks.statements.push({ sql, params });
  if (sql.includes('FOR UPDATE')) {
    return { rows: mocks.accounts.filter((a) => (params![0] as number[]).includes(a.id as number)) };
  }
  if (sql.startsWith('UPDATE buckets')) return { rows: mocks.bucketIds.map((id) => ({ id })) };
  if (sql.startsWith('DELETE FROM bucket_assignments') && mocks.failOnDelete) throw new Error('boom');
  return { rows: [] };
}

vi.mock('./db', () => ({
  query: vi.fn(),
  transaction: async (work: (client: unknown) => Promise<unknown>) => {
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
vi.mock('./auth', () => ({ hashPassword: vi.fn() }));

import { transferBuckets } from './bucket-transfer';

function account(id: number, over: Row = {}): Row {
  return { id, username: `user${id}`, source: 'local', role: 'viewer', is_active: true, ...over };
}

const actor = { id: 1, username: 'boss' };
const writes = () => mocks.statements.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s.sql));

beforeEach(() => {
  mocks.statements = [];
  mocks.accounts = [account(5), account(7, { role: 'bucket-creator' })];
  mocks.bucketIds = [11, 12];
  mocks.failOnDelete = false;
  mocks.events = [];
  mocks.audit.mockReset();
});

describe('transferBuckets', () => {
  it('moves the active buckets, drops the new owner shares and audits after commit', async () => {
    expect(await transferBuckets(5, 7, actor)).toEqual({ ok: true, count: 2 });
    expect(mocks.statements[0].sql).toMatch(/ORDER BY id\s+FOR UPDATE/);
    expect(writes()[0].sql).toContain('WHERE user_id = $1 AND is_active = true');
    expect(writes()[1]).toEqual({
      sql: 'DELETE FROM bucket_assignments WHERE user_id = $1 AND bucket_id = ANY($2::int[])',
      params: [7, [11, 12]],
    });
    expect(mocks.events).toEqual(['commit', 'audit']);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'bucket.transferred',
        details: { from_username: 'user5', to_username: 'user7', bucket_count: 2 },
      })
    );
  });

  it('never reads credential columns', async () => {
    await transferBuckets(5, 7, actor);
    for (const { sql } of mocks.statements) {
      expect(sql).not.toMatch(/access_key_id|secret_access_key|session_token/);
    }
  });

  it('refuses the same user as source and recipient', async () => {
    expect(await transferBuckets(5, 5, actor)).toMatchObject({ ok: false, status: 400 });
    expect(mocks.statements).toHaveLength(0);
  });

  it.each([
    ['a viewer', { role: 'viewer' }],
    ['an uploader', { role: 'uploader' }],
    ['a deactivated admin', { role: 'admin', is_active: false }],
  ])('refuses %s as the new owner', async (_label, over) => {
    mocks.accounts = [account(5), account(7, over)];
    expect(await transferBuckets(5, 7, actor)).toMatchObject({ ok: false, status: 400 });
    expect(writes()).toHaveLength(0);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('reports a missing source or recipient without writing', async () => {
    expect(await transferBuckets(99, 7, actor)).toMatchObject({ ok: false, status: 404 });
    expect(await transferBuckets(5, 99, actor)).toMatchObject({ ok: false, status: 400 });
    expect(writes()).toHaveLength(0);
  });

  it('reports failure and records nothing when a write fails', async () => {
    mocks.failOnDelete = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await transferBuckets(5, 7, actor)).toMatchObject({ ok: false, status: 500 });
    expect(mocks.audit).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
