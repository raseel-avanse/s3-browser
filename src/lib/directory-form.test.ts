import { describe, it, expect } from 'vitest';
import { fieldErrorEntries, testMessage, toConfig, toFormValues } from './directory-form';
import type { DirectoryConfig } from './directory-settings';

const config: DirectoryConfig = {
  enabled: true,
  url: 'ldaps://dc.example.com:636',
  securityMode: 'ldaps',
  signInFormat: 'upn',
  domain: 'example.com',
  searchBase: 'DC=example,DC=com',
  timeoutMs: 5000,
};

describe('directory form', () => {
  it('starts the test fields empty and never sends them with the settings', () => {
    const values = toFormValues(config);
    expect(values).toMatchObject({ timeoutMs: '5000', caCertificate: '', username: '', password: '' });
    expect(toConfig({ ...values, username: 'jsmith', password: 'secret' })).toEqual({ ...config, caCertificate: '', trustAllCertificates: false });
  });

  it.each(['', '  ', 'soon'])('leaves the timeout %j for the server to refuse', (timeoutMs) => {
    expect(toConfig({ ...toFormValues(config), timeoutMs }).timeoutMs).toBeNaN();
  });

  it.each([
    [{ displayName: 'Jane Smith', email: 'jsmith@example.com' }, 'Found Jane Smith (jsmith@example.com).'],
    [{ displayName: 'Jane Smith' }, 'Found Jane Smith.'],
    [{ email: 'jsmith@example.com' }, 'Found jsmith@example.com.'],
  ])('reports the details found', (details, found) => {
    expect(testMessage({ ok: true, status: 'accepted', details })).toEqual({
      kind: 'success',
      text: `Connection succeeded. ${found}`,
    });
  });

  it('warns without details and says which of the three failed', () => {
    expect(testMessage({ ok: true, status: 'accepted' })).toEqual({
      kind: 'warning',
      text: 'Connection succeeded, but no user details were found. Check the search base.',
    });
    expect(testMessage({ ok: true, status: 'unreachable' })?.text).toBe('Could not reach the server.');
    expect(testMessage({ ok: true, status: 'untrusted_certificate' })?.text).toBe(
      'The server certificate is not trusted.'
    );
    expect(testMessage({ ok: true, status: 'rejected' })?.text).toBe('The username or password was rejected.');
  });

  it('shows field errors beside their fields and other errors as a message', () => {
    const fieldErrors = { url: 'bad url', password: 'needed', unknown: 'ignored' };
    expect(fieldErrorEntries(fieldErrors)).toEqual([['url', 'bad url'], ['password', 'needed']]);
    expect(fieldErrorEntries(undefined)).toEqual([]);
    expect(testMessage({ ok: false, error: 'Check the highlighted fields', fieldErrors })).toBeNull();
    expect(testMessage({ ok: false, error: 'Not authorized' })).toEqual({ kind: 'error', text: 'Not authorized' });
  });
});
