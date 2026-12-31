import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: null as null | { id: number; username: string; role: string },
  query: vi.fn(),
  audit: vi.fn(),
  verify: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getCurrentUserOptional: async () => mocks.user }));
vi.mock('@/lib/audit', () => ({ createAuditLog: mocks.audit }));
vi.mock('@/lib/db', () => ({ query: mocks.query }));
vi.mock('@/lib/directory-gateway', () => ({ verifyPassword: mocks.verify }));

import { getDirectorySettings, saveDirectorySettings, testDirectoryConnection } from './directory-settings';
import type { DirectoryConfig } from '@/lib/directory-settings';

const admin = { id: 1, username: 'boss', role: 'admin' };
const PASSWORD = 'S3cret!pass';

const config: DirectoryConfig = {
  enabled: true,
  url: 'ldaps://dc.example.com:636',
  securityMode: 'ldaps',
  signInFormat: 'upn',
  domain: 'example.com',
  searchBase: 'DC=example,DC=com',
  timeoutMs: 5000,
  caCertificate: '',
  trustAllCertificates: false,
};

const audited = () => mocks.audit.mock.calls.map(([entry]) => entry);

/** Everything written to the database, the audit log and the console. */
let logged: unknown[][];
const everythingWritten = () => JSON.stringify([mocks.query.mock.calls, audited(), logged]);

beforeEach(() => {
  mocks.user = admin;
  mocks.query.mockReset().mockResolvedValue({ rows: [] });
  mocks.audit.mockReset();
  mocks.verify.mockReset().mockResolvedValue({ status: 'accepted', details: { displayName: 'Jane Smith' } });
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    logged.push(args);
  });
});

describe('directory settings actions', () => {
  it.each([
    ['no session', null],
    ['a non-admin', { id: 2, username: 'vi', role: 'bucket-creator' }],
  ])('refuse %s', async (_label, user) => {
    mocks.user = user;
    const refused = { ok: false, error: 'Not authorized' };
    await expect(getDirectorySettings()).resolves.toEqual(refused);
    await expect(saveDirectorySettings(config)).resolves.toEqual(refused);
    await expect(testDirectoryConnection(config, 'jsmith', PASSWORD)).resolves.toEqual(refused);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('read the settings, and report a read failure as an error', async () => {
    mocks.query.mockResolvedValue({ rows: [{ value: config }] });
    await expect(getDirectorySettings()).resolves.toEqual({ ok: true, config });

    mocks.query.mockRejectedValue(new Error('down'));
    await expect(getDirectorySettings()).resolves.toEqual({ ok: false, error: 'Could not load directory settings' });
  });

  it('store the settings, then audit the change under the session admin', async () => {
    await expect(saveDirectorySettings(config)).resolves.toEqual({ ok: true, config });
    expect(mocks.query.mock.calls[0][1]).toEqual(['ldap', JSON.stringify(config), 1]);
    expect(mocks.query.mock.invocationCallOrder[0]).toBeLessThan(mocks.audit.mock.invocationCallOrder[0]);
    expect(audited()).toEqual([
      {
        user_id: 1,
        username: 'boss',
        action: 'settings.directory_update',
        resource_type: 'settings',
        details: { enabled: true, url: config.url, mode: 'ldaps', trustAllCertificates: false, result: 'saved' },
        status: 'success',
      },
    ]);
  });

  it('save nothing when invalid or when storing fails, and audit both', async () => {
    const invalid = await saveDirectorySettings({ ...config, url: 'ldap://admin:pw@dc.example.com' });
    expect(invalid).toMatchObject({ ok: false, fieldErrors: { url: expect.any(String) } });
    expect(mocks.query).not.toHaveBeenCalled();

    mocks.query.mockRejectedValue(new Error('down'));
    await expect(saveDirectorySettings(config)).resolves.toEqual({
      ok: false,
      error: 'Could not save directory settings',
    });
    expect(audited().map((e) => [e.details.result, e.status])).toEqual([
      ['invalid', 'failure'],
      ['failed', 'failure'],
    ]);
    expect(audited()[0].details.url).toBe('ldap://dc.example.com');
  });

  it('test the unsaved settings, save nothing, and never keep the password', async () => {
    const result = await testDirectoryConnection({ ...config, enabled: false }, ' jsmith ', PASSWORD);
    expect(result).toEqual({ ok: true, status: 'accepted', details: { displayName: 'Jane Smith' } });
    expect(mocks.verify).toHaveBeenCalledWith({ ...config, enabled: false }, 'jsmith', PASSWORD);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(audited()[0]).toMatchObject({
      action: 'settings.directory_test',
      status: 'success',
      details: { url: config.url, mode: 'ldaps', tested_username: 'jsmith', result: 'accepted' },
    });
    expect(JSON.stringify(result) + everythingWritten()).not.toContain(PASSWORD);
  });

  it.each(['rejected', 'unreachable', 'untrusted_certificate'])('audit a %s test as a failure', async (status) => {
    mocks.verify.mockResolvedValue({ status });
    await expect(testDirectoryConnection(config, 'jsmith', PASSWORD)).resolves.toEqual({ ok: true, status });
    expect(audited()[0]).toMatchObject({ status: 'failure', details: { result: status } });
  });

  it('name the missing or unusable test fields, and audit the stopped test', async () => {
    const blank = { ...config, url: '', domain: '', searchBase: '' };
    const result = await testDirectoryConnection(blank, '', '');
    expect(result).toMatchObject({ ok: false });
    expect(Object.keys((result as { fieldErrors: object }).fieldErrors).sort()).toEqual(
      ['domain', 'password', 'searchBase', 'url', 'username']
    );

    for (const name of ['jsmith@other.com', 'OTHER\\jsmith']) {
      await expect(testDirectoryConnection(config, name, PASSWORD)).resolves.toMatchObject({
        ok: false,
        fieldErrors: { username: expect.stringContaining('@') },
      });
    }
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(audited().map((e) => [e.action, e.details.result, e.status])).toEqual(
      Array(3).fill(['settings.directory_test', 'invalid', 'failure'])
    );
    expect(everythingWritten()).not.toContain(PASSWORD);
  });

  it('keep the password out of the log when the test itself fails', async () => {
    mocks.verify.mockRejectedValue(new Error(`boom ${PASSWORD}`));
    const result = await testDirectoryConnection(config, 'jsmith', PASSWORD);
    expect(result).toEqual({ ok: false, error: 'Could not run the connection test' });
    expect(everythingWritten()).not.toContain(PASSWORD);
  });
});
