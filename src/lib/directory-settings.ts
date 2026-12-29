/**
 * The saved Active Directory connection, kept in `app_settings` under the key
 * `ldap`. Server only: never re-export these from a 'use server' file.
 */

import { X509Certificate } from 'node:crypto';
import { z } from 'zod';
import { query } from './db';

export interface DirectoryConfig {
  enabled: boolean;
  url: string;
  securityMode: 'ldaps' | 'starttls';
  signInFormat: 'upn' | 'down-level';
  domain: string;
  searchBase: string;
  timeoutMs: number;
  caCertificate?: string;
  /** Accept any server certificate. Off by default. */
  trustAllCertificates?: boolean;
}

export type FieldErrors = Partial<Record<keyof DirectoryConfig | 'username' | 'password', string>>;

export type ValidationResult =
  | { ok: true; config: DirectoryConfig }
  | { ok: false; fieldErrors: FieldErrors };

export const DEFAULT_DIRECTORY_CONFIG: DirectoryConfig = {
  enabled: false,
  url: '',
  securityMode: 'ldaps',
  signInFormat: 'upn',
  domain: '',
  searchBase: '',
  timeoutMs: 5000,
  caCertificate: '',
  trustAllCertificates: false,
};

export const SCHEME_ERROR = 'Use ldaps:// for LDAPS or ldap:// for StartTLS';
export const REQUIRED_TO_ENABLE_ERROR = 'Required to enable directory sign-in';
export const TIMEOUT_ERROR = 'Enter a timeout from 1000 to 30000 ms';
export const URL_ERROR = 'Enter a server URL such as ldaps://dc.example.com:636';
export const CA_ERROR = 'Enter a certificate in PEM format';

const SETTINGS_KEY = 'ldap';

const text = z.string().trim().default('');
const timeoutMessage = () => ({ message: TIMEOUT_ERROR });

const configSchema = z.object({
  enabled: z.boolean().default(false),
  url: text,
  securityMode: z.enum(['ldaps', 'starttls'], { errorMap: () => ({ message: 'Choose LDAPS or StartTLS' }) }),
  signInFormat: z.enum(['upn', 'down-level'], { errorMap: () => ({ message: 'Choose a sign-in format' }) }),
  domain: text,
  searchBase: text,
  timeoutMs: z
    .number({ errorMap: timeoutMessage })
    .int(TIMEOUT_ERROR)
    .min(1000, TIMEOUT_ERROR)
    .max(30000, TIMEOUT_ERROR),
  caCertificate: text,
  trustAllCertificates: z.boolean().default(false),
});

function urlError(url: string, securityMode: DirectoryConfig['securityMode']): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return URL_ERROR;
  }
  const expected = securityMode === 'ldaps' ? 'ldaps:' : 'ldap:';
  if (parsed.protocol !== expected) return SCHEME_ERROR;
  // Credentials in the URL would be stored and audited.
  if (!parsed.hostname || parsed.username || parsed.password) return URL_ERROR;
  return null;
}

/** True when the text is one or more readable PEM certificates and nothing else. */
function isPemCertificate(pem: string): boolean {
  const block = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
  const blocks = pem.match(block);
  if (!blocks || pem.replace(block, '').trim() !== '') return false;
  try {
    for (const certificate of blocks) new X509Certificate(certificate);
    return true;
  } catch {
    return false;
  }
}

/** Check the settings as typed. `url`, `domain` and `searchBase` are only required while enabled. */
export function validateDirectoryConfig(input: unknown): ValidationResult {
  const parsed = configSchema.safeParse(input ?? {});
  const raw = (input ?? {}) as Record<string, unknown>;
  const fieldErrors: FieldErrors = {};

  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path[0] as keyof DirectoryConfig | undefined;
      if (field) fieldErrors[field] ??= issue.message;
    }
  }

  // The checks between fields run even when another field is already wrong.
  const value = (name: string) => (typeof raw[name] === 'string' ? (raw[name] as string).trim() : '');
  const url = value('url');
  const mode = raw.securityMode;
  if (url && (mode === 'ldaps' || mode === 'starttls')) {
    const error = urlError(url, mode);
    if (error) fieldErrors.url ??= error;
  }
  if (raw.enabled === true) {
    for (const field of ['url', 'domain', 'searchBase'] as const) {
      if (!value(field)) fieldErrors[field] ??= REQUIRED_TO_ENABLE_ERROR;
    }
  }
  const ca = value('caCertificate');
  if (ca && !isPemCertificate(ca)) fieldErrors.caCertificate ??= CA_ERROR;

  if (!parsed.success || Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return { ok: true, config: parsed.data };
}

/**
 * The saved settings, or the defaults (disabled) when nothing is saved. A read
 * error is raised to the caller: it must never look like "disabled".
 */
export async function getDirectoryConfig(): Promise<DirectoryConfig> {
  const result = await query<{ value: Partial<DirectoryConfig> | null }>(
    'SELECT value FROM app_settings WHERE key = $1',
    [SETTINGS_KEY]
  );
  return { ...DEFAULT_DIRECTORY_CONFIG, ...(result.rows[0]?.value ?? {}) };
}

/** Upsert settings that have already passed validateDirectoryConfig. */
export async function saveDirectoryConfig(config: DirectoryConfig, updatedBy: number): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value, updated_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (key)
     DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`,
    [SETTINGS_KEY, JSON.stringify(config), updatedBy]
  );
}
