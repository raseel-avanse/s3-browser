/**
 * The only module that talks to the directory. Server only: never re-export
 * anything here from a 'use server' file.
 *
 * A password is sent only over an encrypted connection with a verified
 * certificate. One check uses one connection, and ldapts is never allowed to
 * open a second one: after a dropped StartTLS connection it would reconnect
 * without encryption.
 */

import net from 'node:net';
import tls from 'node:tls';
import { Client, EqualityFilter, type ClientOptions } from 'ldapts';
import type { DirectoryConfig } from './directory-settings';

export interface DirectoryUserDetails {
  displayName?: string;
  email?: string;
}

export type DirectoryCheckResult =
  | { status: 'accepted'; details?: DirectoryUserDetails }
  | { status: 'rejected' }
  | { status: 'unreachable' }
  | { status: 'untrusted_certificate' };

const INVALID_CREDENTIALS = 49;

/** Node's codes for a certificate chain or host name that does not verify. */
const CERTIFICATE_ERRORS = new Set([
  'CERT_CHAIN_TOO_LONG',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_FORMAT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** The connection being used by one check, so it can be torn down on any path. */
interface Connection {
  client?: Client;
  sockets: net.Socket[];
  accepted: boolean;
  expired: boolean;
}

/** TLS settings for the URL's host. Only `trustAllCertificates` turns verification off. */
function tlsOptions(host: string, { caCertificate, trustAllCertificates }: DirectoryConfig): tls.ConnectionOptions {
  return {
    rejectUnauthorized: trustAllCertificates !== true,
    // Server name indication takes a host name, never an IP address.
    ...(net.isIP(host) ? {} : { servername: host }),
    // StartTLS upgrades an open socket, so Node has no host name of its own to check.
    checkServerIdentity: (_name, certificate) => tls.checkServerIdentity(host, certificate),
    // `ca` replaces Node's roots, so they are listed alongside the saved certificate.
    ...(caCertificate ? { ca: [...tls.rootCertificates, caCertificate] } : {}),
  };
}

/** Allow each kind of socket once, and remember it. */
function socketFactories(sockets: net.Socket[]): Pick<ClientOptions, 'createConnection' | 'createSecureConnection'> {
  const once = <T extends (...args: any[]) => net.Socket>(connect: T): T => {
    let used = false;
    return ((...args: any[]) => {
      if (used) throw new Error('The directory connection was lost');
      used = true;
      const socket = connect(...args);
      sockets.push(socket);
      return socket;
    }) as T;
  };
  return {
    createConnection: once(((...args: any[]) => (net.connect as any)(...args)) as typeof net.connect),
    createSecureConnection: once(((...args: any[]) => (tls.connect as any)(...args)) as typeof tls.connect),
  };
}

function firstText(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  const text = first?.toString().trim();
  return text ? text : undefined;
}

async function readDetails(
  client: Client,
  config: DirectoryConfig,
  shortName: string
): Promise<DirectoryUserDetails | undefined> {
  const filter =
    config.signInFormat === 'upn'
      ? new EqualityFilter({ attribute: 'userPrincipalName', value: `${shortName}@${config.domain}` })
      : new EqualityFilter({ attribute: 'sAMAccountName', value: shortName });
  // A filter object carries the value as data, so filter characters have no effect.
  const { searchEntries } = await client.search(config.searchBase, {
    scope: 'sub',
    filter,
    attributes: ['displayName', 'mail'],
    sizeLimit: 2,
  });
  if (searchEntries.length !== 1) return undefined;

  const displayName = firstText(searchEntries[0].displayName);
  const email = firstText(searchEntries[0].mail);
  if (!displayName && !email) return undefined;
  return { ...(displayName ? { displayName } : {}), ...(email ? { email } : {}) };
}

async function runCheck(
  connection: Connection,
  config: DirectoryConfig,
  shortName: string,
  password: string
): Promise<DirectoryCheckResult> {
  const url = new URL(config.url);
  const scheme = { ldaps: 'ldaps:', starttls: 'ldap:' }[config.securityMode];
  if (!scheme || url.protocol !== scheme) {
    throw Object.assign(new Error('URL does not match the security mode'), { name: 'ConfigurationError' });
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');

  const client = new Client({
    url: config.url,
    timeout: config.timeoutMs,
    connectTimeout: config.timeoutMs,
    // Giving TLS options to an ldap:// client would make ldapts skip StartTLS.
    ...(config.securityMode === 'ldaps' ? { tlsOptions: tlsOptions(host, config) } : {}),
    ...socketFactories(connection.sockets),
  });
  connection.client = client;

  if (config.securityMode === 'starttls') {
    await client.startTLS(tlsOptions(host, config));
    // Never bind unless the upgraded connection is still the current one.
    if (!client.isConnected) throw new Error('The directory connection was lost');
  }
  if (connection.expired) throw new Error('Deadline passed');

  const bindName =
    config.signInFormat === 'upn' ? `${shortName}@${config.domain}` : `${config.domain}\\${shortName}`;
  try {
    await client.bind(bindName, password);
  } catch (error) {
    if ((error as { code?: unknown }).code === INVALID_CREDENTIALS) return { status: 'rejected' };
    throw error;
  }
  connection.accepted = true;
  if (connection.expired) return { status: 'accepted' };

  try {
    const details = await readDetails(client, config, shortName);
    return details ? { status: 'accepted', details } : { status: 'accepted' };
  } catch {
    return { status: 'accepted' };
  }
}

/** Unbind without waiting, then drop the sockets, so closing never outlasts the deadline. */
function close(connection: Connection): void {
  try {
    void connection.client?.unbind().catch(() => {});
  } catch {
    // Closing is best effort.
  }
  for (const socket of connection.sockets) socket.destroy();
}

/** Log which kind of failure it was: the error name and code only. */
function logFailure(status: 'unreachable' | 'untrusted_certificate', name: unknown, code: unknown): void {
  console.error(`[Directory] ${status}: name=${String(name ?? 'Error')} code=${String(code ?? 'none')}`);
}

/**
 * Check a password against the directory and, when accepted, read the user's
 * details. Never throws, never retries and returns within config.timeoutMs.
 */
export async function verifyPassword(
  config: DirectoryConfig,
  shortName: string,
  password: string
): Promise<DirectoryCheckResult> {
  // An empty password is an anonymous bind, and a name with @ or \ could pick another domain.
  if (!password || !shortName || /[@\\]/.test(shortName)) return { status: 'rejected' };

  const connection: Connection = { sockets: [], accepted: false, expired: false };
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<DirectoryCheckResult>((resolve) => {
    timer = setTimeout(() => {
      connection.expired = true;
      if (connection.accepted) return resolve({ status: 'accepted' });
      logFailure('unreachable', 'DeadlineExceeded', undefined);
      resolve({ status: 'unreachable' });
    }, config.timeoutMs);
  });

  const check = runCheck(connection, config, shortName, password).catch(
    (error: { name?: unknown; code?: unknown }): DirectoryCheckResult => {
      // After the deadline this is the abandoned operation failing: already reported.
      const status =
        typeof error?.code === 'string' && CERTIFICATE_ERRORS.has(error.code)
          ? 'untrusted_certificate'
          : 'unreachable';
      if (!connection.expired) logFailure(status, error?.name, error?.code);
      return { status };
    }
  );

  try {
    return await Promise.race([check, deadline]);
  } finally {
    clearTimeout(timer);
    close(connection);
  }
}
