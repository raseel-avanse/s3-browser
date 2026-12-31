'use server';

/**
 * Admin actions for the Active Directory card: read, save and test. Each one
 * checks for a signed-in admin first; the actor is never taken from the client.
 * The test password is never stored, logged, audited or returned.
 */

import { getCurrentUserOptional } from '@/lib/session';
import { createAuditLog } from '@/lib/audit';
import {
  getDirectoryConfig,
  saveDirectoryConfig,
  validateDirectoryConfig,
  type DirectoryConfig,
  type FieldErrors,
} from '@/lib/directory-settings';
import { verifyPassword, type DirectoryUserDetails } from '@/lib/directory-gateway';

export type ReadDirectoryResult = { ok: true; config: DirectoryConfig } | { ok: false; error: string };

export type SaveDirectoryResult =
  | { ok: true; config: DirectoryConfig }
  | { ok: false; error: string; fieldErrors?: FieldErrors };

export type TestDirectoryResult =
  | {
      ok: true;
      status: 'accepted' | 'rejected' | 'unreachable' | 'untrusted_certificate';
      details?: DirectoryUserDetails;
    }
  | { ok: false; error: string; fieldErrors?: FieldErrors };

const NOT_AUTHORIZED = 'Not authorized';
const INVALID = 'Check the highlighted fields';
const REQUIRED_TO_TEST = 'Required to test the connection';
const SHORT_NAME_ONLY = 'Enter the short username, without @ or \\';

async function currentAdmin() {
  const user = await getCurrentUserOptional();
  return user?.role === 'admin' ? user : null;
}

type Admin = NonNullable<Awaited<ReturnType<typeof currentAdmin>>>;

/** What an audit entry says about the settings. The input may be anything at all. */
function auditedSettings(input: unknown) {
  const raw = (input ?? {}) as Record<string, unknown>;
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  return {
    enabled: raw.enabled === true,
    // Never keep a user name or password written into the URL.
    url: url.replace(/\/\/[^/]*@/, '//'),
    mode: typeof raw.securityMode === 'string' ? raw.securityMode : '',
    trustAllCertificates: raw.trustAllCertificates === true,
  };
}

async function audit(
  admin: Admin,
  action: 'settings.directory_update' | 'settings.directory_test',
  succeeded: boolean,
  details: Record<string, unknown>
) {
  await createAuditLog({
    user_id: admin.id,
    username: admin.username,
    action,
    resource_type: 'settings',
    details,
    status: succeeded ? 'success' : 'failure',
  });
}

export async function getDirectorySettings(): Promise<ReadDirectoryResult> {
  try {
    if (!(await currentAdmin())) return { ok: false, error: NOT_AUTHORIZED };
    return { ok: true, config: await getDirectoryConfig() };
  } catch (error) {
    console.error('[Directory] Failed to read settings:', error);
    return { ok: false, error: 'Could not load directory settings' };
  }
}

export async function saveDirectorySettings(input: DirectoryConfig): Promise<SaveDirectoryResult> {
  try {
    const admin = await currentAdmin();
    if (!admin) return { ok: false, error: NOT_AUTHORIZED };

    const record = (result: string) =>
      audit(admin, 'settings.directory_update', result === 'saved', { ...auditedSettings(input), result });

    const validation = validateDirectoryConfig(input);
    if (!validation.ok) {
      await record('invalid');
      return { ok: false, error: INVALID, fieldErrors: validation.fieldErrors };
    }

    try {
      await saveDirectoryConfig(validation.config, admin.id);
    } catch (error) {
      await record('failed');
      throw error;
    }
    await record('saved');
    return { ok: true, config: validation.config };
  } catch (error) {
    console.error('[Directory] Failed to save settings:', error);
    return { ok: false, error: 'Could not save directory settings' };
  }
}

export async function testDirectoryConnection(
  input: DirectoryConfig,
  username: string,
  password: string
): Promise<TestDirectoryResult> {
  try {
    const admin = await currentAdmin();
    if (!admin) return { ok: false, error: NOT_AUTHORIZED };

    const name = typeof username === 'string' ? username.trim() : '';
    const secret = typeof password === 'string' ? password : '';
    const record = (result: string) =>
      audit(admin, 'settings.directory_test', result === 'accepted', {
        ...auditedSettings(input),
        tested_username: name,
        result,
      });

    // The settings are tested as typed, whether or not sign-in is switched on.
    const validation = validateDirectoryConfig({ ...(input ?? {}), enabled: false });
    const fieldErrors: FieldErrors = validation.ok ? {} : { ...validation.fieldErrors };
    for (const field of ['url', 'domain', 'searchBase'] as const) {
      const value = input?.[field];
      if (typeof value !== 'string' || !value.trim()) fieldErrors[field] ??= REQUIRED_TO_TEST;
    }
    if (!name) fieldErrors.username = REQUIRED_TO_TEST;
    else if (/[@\\]/.test(name)) fieldErrors.username = SHORT_NAME_ONLY;
    if (!secret) fieldErrors.password = REQUIRED_TO_TEST;

    if (!validation.ok || Object.keys(fieldErrors).length > 0) {
      await record('invalid');
      return { ok: false, error: INVALID, fieldErrors };
    }

    const check = await verifyPassword(validation.config, name, secret);
    await record(check.status);
    return { ok: true, ...check };
  } catch (error) {
    // The error name only: nothing typed into the form may reach the log.
    console.error('[Directory] Connection test failed:', error instanceof Error ? error.name : 'Error');
    return { ok: false, error: 'Could not run the connection test' };
  }
}
