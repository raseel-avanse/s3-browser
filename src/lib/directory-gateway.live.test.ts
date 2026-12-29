/**
 * Opt-in check against a throwaway OpenLDAP container. Skipped unless
 * LDAP_CHECK=1; the set-up is in README.md, "OpenLDAP check".
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { verifyPassword } from './directory-gateway';
import type { DirectoryConfig } from './directory-settings';

const enabled = process.env.LDAP_CHECK === '1';
const ldapPort = process.env.LDAP_CHECK_PORT ?? '1389';
const ldapsPort = process.env.LDAP_CHECK_TLS_PORT ?? '1636';

// OpenLDAP only binds with a DN, so the "domain" completes the DN of the test
// user: cn=jsmith@check,dc=example,dc=org.
const SHORT_NAME = 'cn=jsmith';
const DOMAIN = 'check,dc=example,dc=org';
const PASSWORD = 'check-password';

// The certificate names only "localhost", so 127.0.0.1 is the wrong host name.
const modes = [
  { securityMode: 'ldaps' as const, url: `ldaps://localhost:${ldapsPort}`, wrongHost: `ldaps://127.0.0.1:${ldapsPort}` },
  { securityMode: 'starttls' as const, url: `ldap://localhost:${ldapPort}`, wrongHost: `ldap://127.0.0.1:${ldapPort}` },
];

describe.skipIf(!enabled).each(modes)('OpenLDAP over $securityMode', ({ securityMode, url, wrongHost }) => {
  const config = (): DirectoryConfig => ({
    enabled: true,
    url,
    securityMode,
    signInFormat: 'upn',
    domain: DOMAIN,
    searchBase: 'dc=example,dc=org',
    timeoutMs: 5000,
    caCertificate: readFileSync(process.env.LDAP_CHECK_CA ?? '', 'utf8'),
  });

  it('accepts a good password', async () => {
    await expect(verifyPassword(config(), SHORT_NAME, PASSWORD)).resolves.toMatchObject({ status: 'accepted' });
  });

  it('rejects a wrong password', async () => {
    await expect(verifyPassword(config(), SHORT_NAME, 'not-the-password')).resolves.toEqual({ status: 'rejected' });
  });

  it('accepts an untrusted certificate when trusting all', async () => {
    const trusting = { ...config(), caCertificate: '', trustAllCertificates: true };
    await expect(verifyPassword(trusting, SHORT_NAME, PASSWORD)).resolves.toMatchObject({ status: 'accepted' });
  });

  it('refuses a certificate that is not trusted', async () => {
    await expect(verifyPassword({ ...config(), caCertificate: '' }, SHORT_NAME, PASSWORD)).resolves.toEqual({
      status: 'untrusted_certificate',
    });
  });

  it('refuses a certificate for another host name', async () => {
    await expect(verifyPassword({ ...config(), url: wrongHost }, SHORT_NAME, PASSWORD)).resolves.toEqual({
      status: 'untrusted_certificate',
    });
  });
});
