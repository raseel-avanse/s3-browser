import { describe, it, expect, vi, beforeEach } from 'vitest';
import { rootCertificates } from 'node:tls';

const query = vi.hoisted(() => vi.fn());
vi.mock('./db', () => ({ query }));

import {
  CA_ERROR,
  DEFAULT_DIRECTORY_CONFIG,
  REQUIRED_TO_ENABLE_ERROR,
  SCHEME_ERROR,
  TIMEOUT_ERROR,
  URL_ERROR,
  getDirectoryConfig,
  saveDirectoryConfig,
  validateDirectoryConfig,
  type DirectoryConfig,
} from './directory-settings';

const valid: DirectoryConfig = {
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

function errorsFor(input: unknown) {
  const result = validateDirectoryConfig(input);
  return result.ok ? {} : result.fieldErrors;
}

// A block body: a function returned from beforeEach would be run as a teardown.
beforeEach(() => {
  query.mockReset();
});

describe('directory settings validation', () => {
  it('accepts complete settings and trims the text fields', () => {
    const result = validateDirectoryConfig({ ...valid, domain: '  example.com ', caCertificate: rootCertificates[0] });
    expect(result).toEqual({ ok: true, config: { ...valid, caCertificate: rootCertificates[0].trim() } });
  });

  it('rejects a scheme that does not match the mode, only when a URL is entered', () => {
    expect(errorsFor({ ...valid, url: 'ldap://dc.example.com' })).toEqual({ url: SCHEME_ERROR });
    expect(errorsFor({ ...valid, securityMode: 'starttls' })).toEqual({ url: SCHEME_ERROR });
    expect(errorsFor({ ...valid, enabled: false, url: '' })).toEqual({});
    expect(errorsFor({ ...valid, url: 'ldaps://' })).toEqual({ url: URL_ERROR });
    expect(errorsFor({ ...valid, url: 'ldaps://admin:secret@dc.example.com' })).toEqual({ url: URL_ERROR });
    expect(errorsFor({ ...valid, securityMode: 'none' })).toHaveProperty('securityMode');
  });

  it('names every missing field when enabled, and allows them empty when disabled', () => {
    const blank = { ...valid, url: '', domain: ' ', searchBase: '' };
    expect(errorsFor(blank)).toEqual({
      url: REQUIRED_TO_ENABLE_ERROR,
      domain: REQUIRED_TO_ENABLE_ERROR,
      searchBase: REQUIRED_TO_ENABLE_ERROR,
    });
    expect(errorsFor({ ...blank, enabled: false })).toEqual({});
  });

  it.each([999, 30001, 1500.5, Number.NaN, '5000', undefined])('rejects a timeout of %s', (timeoutMs) => {
    expect(errorsFor({ ...valid, timeoutMs })).toEqual({ timeoutMs: TIMEOUT_ERROR });
  });

  it.each([
    'not a certificate',
    '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
    `${rootCertificates[0]}\ntrailing text`,
  ])('rejects an unreadable CA certificate', (caCertificate) => {
    expect(errorsFor({ ...valid, caCertificate })).toEqual({ caCertificate: CA_ERROR });
  });
});

describe('directory settings store', () => {
  it('returns disabled defaults when nothing is saved', async () => {
    query.mockResolvedValue({ rows: [] });
    await expect(getDirectoryConfig()).resolves.toEqual(DEFAULT_DIRECTORY_CONFIG);
    expect(DEFAULT_DIRECTORY_CONFIG).toMatchObject({
      enabled: false, securityMode: 'ldaps', signInFormat: 'upn', timeoutMs: 5000,
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('app_settings'), ['ldap']);
  });

  it('stores under the key ldap with the admin, and reads it back', async () => {
    query.mockResolvedValue({ rows: [] });
    await saveDirectoryConfig(valid, 7);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('ON CONFLICT (key)');
    expect(params[0]).toBe('ldap');
    expect(params[2]).toBe(7);

    query.mockResolvedValue({ rows: [{ value: JSON.parse(params[1]) }] });
    await expect(getDirectoryConfig()).resolves.toEqual(valid);
  });

  it('raises a read error instead of reporting disabled', async () => {
    query.mockRejectedValue(new Error('connection refused'));
    await expect(getDirectoryConfig()).rejects.toThrow('connection refused');
  });
});
