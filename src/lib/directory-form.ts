/**
 * Field handling and messages for the Active Directory card. Runs in the
 * browser, so it imports types only from the server modules.
 */

import type { TestDirectoryResult } from '@/actions/directory-settings';
import type { DirectoryConfig } from './directory-settings';

export interface DirectoryFormValues {
  enabled: boolean;
  url: string;
  securityMode: DirectoryConfig['securityMode'];
  signInFormat: DirectoryConfig['signInFormat'];
  domain: string;
  searchBase: string;
  timeoutMs: string;
  caCertificate: string;
  trustAllCertificates: boolean;
  username: string;
  password: string;
}

export interface TestMessage {
  kind: 'success' | 'warning' | 'error';
  text: string;
}

const FIELDS: (keyof DirectoryFormValues)[] = [
  'enabled',
  'url',
  'securityMode',
  'signInFormat',
  'domain',
  'searchBase',
  'timeoutMs',
  'caCertificate',
  'trustAllCertificates',
  'username',
  'password',
];

/** Form values for the saved settings. The test fields always start empty. */
export function toFormValues(config: DirectoryConfig): DirectoryFormValues {
  return {
    ...config,
    timeoutMs: String(config.timeoutMs),
    caCertificate: config.caCertificate ?? '',
    trustAllCertificates: config.trustAllCertificates ?? false,
    username: '',
    password: '',
  };
}

/** The settings to send: the test username and password are never part of them. */
export function toConfig(values: DirectoryFormValues): DirectoryConfig {
  const { username: _username, password: _password, timeoutMs, ...settings } = values;
  // Anything that is not a number is left for the server to refuse.
  return { ...settings, timeoutMs: timeoutMs.trim() ? Number(timeoutMs) : Number.NaN };
}

/** The server's field errors that belong to a field on this form. */
export function fieldErrorEntries(
  fieldErrors: Partial<Record<string, string>> | undefined
): [keyof DirectoryFormValues, string][] {
  return FIELDS.flatMap((field) => {
    const message = fieldErrors?.[field];
    return message ? [[field, message] as [keyof DirectoryFormValues, string]] : [];
  });
}

/** What to show after a connection test, or null when only field errors apply. */
export function testMessage(result: TestDirectoryResult): TestMessage | null {
  if (!result.ok) return result.fieldErrors ? null : { kind: 'error', text: result.error };

  switch (result.status) {
    case 'rejected':
      return { kind: 'error', text: 'The username or password was rejected.' };
    case 'untrusted_certificate':
      return { kind: 'error', text: 'The server certificate is not trusted.' };
    case 'unreachable':
      return { kind: 'error', text: 'Could not reach the server.' };
    case 'accepted': {
      const { displayName, email } = result.details ?? {};
      const found = displayName && email ? `${displayName} (${email})` : displayName || email;
      return found
        ? { kind: 'success', text: `Connection succeeded. Found ${found}.` }
        : { kind: 'warning', text: 'Connection succeeded, but no user details were found. Check the search base.' };
    }
  }
}
