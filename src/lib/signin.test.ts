import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  clientQuery: vi.fn(),
  getConfig: vi.fn(),
  verify: vi.fn(),
  compare: vi.fn(),
}));

vi.mock('./db', () => ({
  query: mocks.query,
  transaction: async (work: (client: unknown) => Promise<unknown>) => work({ query: mocks.clientQuery }),
}));
vi.mock('./directory-settings', () => ({ getDirectoryConfig: mocks.getConfig }));
vi.mock('./directory-gateway', () => ({ verifyPassword: mocks.verify }));
vi.mock('bcrypt', () => ({ default: { compare: mocks.compare, hash: async () => 'HASH' } }));

import { authenticate, createSession } from './auth';
import { signInThrottle } from './signin-throttle';

type Row = Record<string, any>;

let users: Row[];
let sessions: number[];
let audits: Row[];

const lower = (value: string) => value.toLowerCase();

async function fakeDb(sql: string, params: any[] = []) {
  if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
  if (sql.includes('INSERT INTO audit_logs')) {
    const [user_id, username, action, resource_type, resource_id, details, ip_address, , status] = params;
    audits.push({ user_id, username, action, resource_type, resource_id, details: JSON.parse(details), ip_address, status });
    return { rows: [] };
  }
  if (sql.includes('INSERT INTO sessions')) {
    if (!users.some((u) => u.id === params[0] && u.is_active)) return { rows: [] };
    sessions.push(params[0]);
    return { rows: [{ id: sessions.length, user_id: params[0], session_token: params[1] }] };
  }
  if (sql.startsWith('INSERT INTO users')) {
    const row = user({ id: users.length + 1, username: params[0], source: 'ad', password_hash: null });
    row.display_name = params[1];
    row.email = params[2];
    users.push(row);
    return { rows: [{ ...row }] };
  }
  if (sql.startsWith('UPDATE users')) {
    const row = users.find((u) => u.id === params[2])!;
    row.display_name = params[0] ?? row.display_name;
    row.email = params[1] ?? row.email;
    return { rows: [{ ...row }] };
  }
  if (sql.includes('WHERE username = $1')) {
    return { rows: users.filter((u) => u.username === params[0] && u.source === 'local') };
  }
  const source = sql.includes("source = 'ad'") ? 'ad' : sql.includes("source = 'local'") ? 'local' : null;
  return {
    rows: users.filter((u) => lower(u.username) === lower(params[0]) && (!source || u.source === source)),
  };
}

function user(over: Row = {}): Row {
  return {
    id: 1,
    username: 'Sam',
    source: 'local',
    role: 'viewer',
    is_active: true,
    must_change_password: false,
    password_hash: 'HASH',
    display_name: null,
    email: null,
    ...over,
  };
}

const adUser = (over: Row = {}) =>
  user({ id: 2, username: 'jdoe', source: 'ad', password_hash: null, display_name: 'J Doe', ...over });

const config = { enabled: true, timeoutMs: 5000 };
const PASSWORD = 's3cret-Passw0rd';
const signIn = (name: string, password = PASSWORD) => authenticate(name, password, '10.0.0.1', 'agent');
const failures = () => audits.filter((a) => a.action === 'login.failed').map((a) => a.details.reason);

let logged: string[];

beforeEach(() => {
  users = [user()];
  sessions = [];
  audits = [];
  logged = [];
  signInThrottle.clear();
  mocks.query.mockReset().mockImplementation(fakeDb);
  mocks.clientQuery.mockReset().mockImplementation(fakeDb);
  mocks.getConfig.mockReset().mockResolvedValue(config);
  mocks.verify.mockReset().mockResolvedValue({ status: 'accepted' });
  mocks.compare.mockReset().mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    logged.push(args.map(String).join(' '));
  });
});

describe('local sign-in', () => {
  it('works without the directory or its settings, and returns no hash', async () => {
    mocks.getConfig.mockRejectedValue(new Error('settings unreadable'));
    mocks.verify.mockRejectedValue(new Error('directory down'));

    const result = await signIn('Sam');

    expect(result).toMatchObject({ status: 'success', user: { username: 'Sam' } });
    expect(result).not.toHaveProperty('user.password_hash');
    expect(mocks.getConfig).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(audits[0]).toMatchObject({ action: 'login.success', details: { source: 'local' } });
  });

  it('refuses a wrong or deactivated local account without asking the directory', async () => {
    mocks.compare.mockResolvedValue(false);
    await expect(signIn('Sam')).resolves.toEqual({ status: 'invalid' });
    users = [user({ is_active: false })];
    await expect(signIn('Sam')).resolves.toEqual({ status: 'invalid' });

    expect(failures()).toEqual(['invalid_password', 'deactivated']);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(sessions).toEqual([]);
  });

  it('refuses a local name typed in another case without asking the directory', async () => {
    await expect(signIn('sam')).resolves.toEqual({ status: 'invalid' });
    expect(failures()).toEqual(['user_not_found']);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(users).toHaveLength(1);
  });
});

describe('directory sign-in', () => {
  it('creates a viewer at first sign-in and audits it', async () => {
    mocks.verify.mockResolvedValue({ status: 'accepted', details: { displayName: 'New Person' } });

    const result = await signIn('nperson');

    expect(result).toMatchObject({
      status: 'success',
      user: { username: 'nperson', source: 'ad', role: 'viewer', display_name: 'New Person' },
    });
    expect(mocks.verify).toHaveBeenCalledTimes(1);
    expect(mocks.verify).toHaveBeenCalledWith(config, 'nperson', PASSWORD);
    expect(audits.map((a) => a.action)).toEqual(['user.auto_create', 'login.success']);
    expect(audits[1].details).toMatchObject({ source: 'ad' });
  });

  it('signs an existing account in under any letter case and refreshes its details', async () => {
    users.push(adUser());
    mocks.verify.mockResolvedValue({ status: 'accepted', details: { email: 'jdoe@example.com' } });

    const result = await signIn('JDoe');

    expect(result).toMatchObject({
      status: 'success',
      user: { id: 2, display_name: 'J Doe', email: 'jdoe@example.com' },
    });
    expect(users).toHaveLength(2);
    expect(audits.map((a) => a.action)).toEqual(['login.success']);
  });

  it('refuses a deactivated account without asking the directory', async () => {
    users.push(adUser({ is_active: false }));
    await expect(signIn('jdoe')).resolves.toEqual({ status: 'invalid' });
    expect(failures()).toEqual(['deactivated']);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(users).toHaveLength(2);
  });

  it('gives no session to an account deactivated while its password was checked', async () => {
    users.push(adUser());
    mocks.verify.mockImplementation(async () => {
      users[1].is_active = false;
      return { status: 'accepted' };
    });

    await expect(signIn('jdoe')).resolves.toEqual({ status: 'invalid' });
    expect(sessions).toEqual([]);
    expect(failures()).toEqual(['deactivated']);
  });

  it('never sends a name AD forbids, a spelling variant or an empty password', async () => {
    const names = [
      ' jsmith',
      'jsmith ',
      'j\tsmith',
      'j@example.com',
      'EXAMPLE\\jsmith',
      'a'.repeat(51),
      'jos\u00e9',
      'j\u0000smith',
      ...'"/[]:;|=,+*?<>'.split('').map((c) => `j${c}smith`),
    ];
    for (const name of names) await expect(signIn(name), name).resolves.toEqual({ status: 'invalid' });
    await expect(signIn('jsmith', '')).resolves.toEqual({ status: 'invalid' });
    expect(mocks.verify).not.toHaveBeenCalled();

    await signIn("Mary O'Neil-Smith_2.x");
    expect(mocks.verify).toHaveBeenCalledTimes(1);
  });

  it('refuses while the directory is disabled, without any limit', async () => {
    mocks.getConfig.mockResolvedValue({ ...config, enabled: false });
    for (let i = 0; i < 7; i++) await expect(signIn('nperson')).resolves.toEqual({ status: 'invalid' });
    expect(failures()).toEqual(Array(7).fill('directory_disabled'));
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it('raises a failure to read the settings', async () => {
    mocks.getConfig.mockRejectedValue(new Error('settings unreadable'));
    await expect(signIn('nperson')).rejects.toThrow('settings unreadable');
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it('reports an unreachable or untrusted directory as unavailable, without counting it', async () => {
    for (const status of ['unreachable', 'untrusted_certificate']) {
      mocks.verify.mockResolvedValue({ status });
      for (let i = 0; i < 4; i++) await expect(signIn('nperson')).resolves.toEqual({ status: 'unavailable' });
    }
    expect(mocks.verify).toHaveBeenCalledTimes(8);
    expect(new Set(failures())).toEqual(new Set(['unavailable']));
    expect(users).toHaveLength(1);
  });

  it('stops asking the directory after five rejections', async () => {
    mocks.verify.mockResolvedValue({ status: 'rejected' });
    for (let i = 0; i < 5; i++) await expect(signIn('nperson')).resolves.toEqual({ status: 'invalid' });
    await expect(signIn('NPerson')).resolves.toEqual({ status: 'throttled' });
    expect(mocks.verify).toHaveBeenCalledTimes(5);
    expect(failures()).toEqual([...Array(5).fill('user_not_found'), 'throttled']);
  });

  it('frees the place of an attempt that throws', async () => {
    mocks.verify.mockRejectedValue(new Error('unexpected'));
    for (let i = 0; i < 6; i++) await expect(signIn('nperson')).rejects.toThrow('unexpected');
    expect(mocks.verify).toHaveBeenCalledTimes(6);
  });

  it('signs in although the detail update and the audit write fail', async () => {
    users.push(adUser());
    mocks.verify.mockResolvedValue({ status: 'accepted', details: { email: 'jdoe@example.com' } });
    mocks.query.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.startsWith('UPDATE users') || sql.includes('audit_logs')) throw new Error('write failed');
      return fakeDb(sql, params);
    });

    await expect(signIn('jdoe')).resolves.toMatchObject({ status: 'success' });
    expect(logged.join('\n')).toContain('Directory detail update error');
    expect(logged.join('\n')).toContain('Failed to create audit log');
  });
});

describe('records', () => {
  it('cuts an over-long name and address so the entry is kept', async () => {
    await authenticate('n'.repeat(80), PASSWORD, '1.2.3.4, '.repeat(20), 'agent');
    expect(audits[0].username).toHaveLength(50);
    expect(audits[0].ip_address).toHaveLength(45);
  });

  it('never stores, audits or logs the password', async () => {
    await signIn('nperson');
    await signIn('Sam');
    mocks.verify.mockResolvedValue({ status: 'rejected' });
    await signIn('other');

    expect(JSON.stringify([audits, users, logged])).not.toContain(PASSWORD);
    expect(JSON.stringify([mocks.query.mock.calls, mocks.clientQuery.mock.calls])).not.toContain(PASSWORD);
  });

  it('creates a session only from an active account, locking its row', async () => {
    users = [user({ is_active: false })];
    await expect(createSession(1)).resolves.toBeNull();
    const sql = mocks.query.mock.calls[0][0] as string;
    expect(sql).toContain('is_active = true');
    expect(sql).toContain('FOR SHARE');
  });
});
