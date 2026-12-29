import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import net, { type AddressInfo } from 'node:net';
import tls, { rootCertificates } from 'node:tls';
import { InvalidCredentialsError } from 'ldapts';

const ldap = vi.hoisted(() => ({
  options: [] as any[],
  connected: true,
  startTLS: vi.fn(),
  bind: vi.fn(),
  search: vi.fn(),
  unbind: vi.fn(),
}));

vi.mock('ldapts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ldapts')>()),
  Client: class {
    constructor(options: unknown) {
      ldap.options.push(options);
    }
    get isConnected() {
      return ldap.connected;
    }
    startTLS = ldap.startTLS;
    bind = ldap.bind;
    search = ldap.search;
    unbind = ldap.unbind;
  },
}));

import { verifyPassword } from './directory-gateway';
import type { DirectoryConfig } from './directory-settings';

const PASSWORD = 'S3cret!pass';

const config: DirectoryConfig = {
  enabled: true,
  url: 'ldaps://dc.example.com:636',
  securityMode: 'ldaps',
  signInFormat: 'upn',
  domain: 'example.com',
  searchBase: 'DC=example,DC=com',
  timeoutMs: 1000,
  caCertificate: '',
};
const startTlsConfig: DirectoryConfig = { ...config, securityMode: 'starttls', url: 'ldap://dc.example.com' };

const failWith = (code: string | number) => Object.assign(new Error(`failed for jsmith ${PASSWORD}`), { code });
const never = () => new Promise<never>(() => {});

let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  ldap.options.length = 0;
  ldap.connected = true;
  ldap.startTLS.mockReset().mockResolvedValue(undefined);
  ldap.bind.mockReset().mockResolvedValue(undefined);
  ldap.search.mockReset().mockResolvedValue({
    searchEntries: [{ displayName: 'Jane Smith', mail: ['jsmith@example.com'] }],
  });
  ldap.unbind.mockReset().mockResolvedValue(undefined);
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  vi.useRealTimers();
});

describe('sign-in and lookup', () => {
  it('accepts a good password and returns the details, over one closed connection', async () => {
    await expect(verifyPassword(config, 'jsmith', PASSWORD)).resolves.toEqual({
      status: 'accepted',
      details: { displayName: 'Jane Smith', email: 'jsmith@example.com' },
    });
    expect(ldap.bind).toHaveBeenCalledExactlyOnceWith('jsmith@example.com', PASSWORD);
    const [base, options] = ldap.search.mock.calls[0];
    expect(base).toBe(config.searchBase);
    expect(options.filter).toMatchObject({ attribute: 'userPrincipalName', value: 'jsmith@example.com' });
    expect(ldap.unbind).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it('signs in as DOMAIN\\name and looks up sAMAccountName in the down-level format', async () => {
    await verifyPassword({ ...config, signInFormat: 'down-level', domain: 'CORP' }, 'jsmith', PASSWORD);
    expect(ldap.bind).toHaveBeenCalledWith('CORP\\jsmith', PASSWORD);
    expect(ldap.search.mock.calls[0][1].filter).toMatchObject({ attribute: 'sAMAccountName', value: 'jsmith' });
  });

  it('keeps filter characters in the name as data', async () => {
    await verifyPassword({ ...config, signInFormat: 'down-level' }, 'a*)(uid=*', PASSWORD);
    const { filter } = ldap.search.mock.calls[0][1];
    expect(filter.value).toBe('a*)(uid=*');
    expect(filter.toString()).toBe('(sAMAccountName=a\\2a\\29\\28uid=\\2a)');
  });

  it.each([
    ['no entry', () => Promise.resolve({ searchEntries: [] })],
    ['two entries', () => Promise.resolve({ searchEntries: [{ mail: 'a@x' }, { mail: 'b@x' }] })],
    ['empty values', () => Promise.resolve({ searchEntries: [{ displayName: [], mail: '' }] })],
    ['a failed lookup', () => Promise.reject(failWith(32))],
  ])('stays accepted without details after %s', async (_label, search) => {
    ldap.search.mockImplementation(search);
    await expect(verifyPassword(config, 'jsmith', PASSWORD)).resolves.toEqual({ status: 'accepted' });
  });
});

describe('failures', () => {
  it('reports only invalid credentials as rejected', async () => {
    ldap.bind.mockRejectedValue(new InvalidCredentialsError());
    await expect(verifyPassword(config, 'jsmith', PASSWORD)).resolves.toEqual({ status: 'rejected' });
    expect(ldap.search).not.toHaveBeenCalled();
    expect(ldap.unbind).toHaveBeenCalledOnce();
  });

  it.each([
    ['', 'jsmith'],
    [PASSWORD, 'jsmith@other.com'],
    [PASSWORD, 'OTHER\\jsmith'],
    [PASSWORD, ''],
  ])('rejects password %j for name %j without connecting', async (password, name) => {
    await expect(verifyPassword(config, name, password)).resolves.toEqual({ status: 'rejected' });
    expect(ldap.options).toHaveLength(0);
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 53])('reports %s as unreachable without retrying', async (code) => {
    ldap.bind.mockRejectedValue(failWith(code));
    await expect(verifyPassword(config, 'jsmith', PASSWORD)).resolves.toEqual({ status: 'unreachable' });
    expect(ldap.bind).toHaveBeenCalledOnce();
    expect(ldap.unbind).toHaveBeenCalledOnce();
  });

  it.each(['DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED'])(
    'reports %s as an untrusted certificate, sending no password over StartTLS',
    async (code) => {
      ldap.bind.mockRejectedValue(failWith(code));
      await expect(verifyPassword(config, 'jsmith', PASSWORD)).resolves.toEqual({ status: 'untrusted_certificate' });

      ldap.bind.mockClear();
      ldap.startTLS.mockRejectedValue(failWith(code));
      await expect(verifyPassword(startTlsConfig, 'jsmith', PASSWORD)).resolves.toEqual({
        status: 'untrusted_certificate',
      });
      expect(ldap.bind).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['refuses StartTLS', () => ldap.startTLS.mockRejectedValue(failWith(2))],
    ['refuses StartTLS with code 49', () => ldap.startTLS.mockRejectedValue(failWith(49))],
    ['drops the connection after StartTLS', () => (ldap.connected = false)],
  ])('sends no password when the server %s', async (_label, arrange) => {
    arrange();
    await expect(verifyPassword(startTlsConfig, 'jsmith', PASSWORD)).resolves.toEqual({ status: 'unreachable' });
    expect(ldap.bind).not.toHaveBeenCalled();
  });

  it.each([
    { url: 'ldap://dc.example.com', securityMode: 'ldaps' as const },
    { url: 'ldaps://dc.example.com', securityMode: 'starttls' as const },
    { url: 'ldap://dc.example.com', securityMode: 'none' as never },
    { url: 'not a url', securityMode: 'ldaps' as const },
  ])('never connects with $securityMode and $url', async (settings) => {
    await expect(verifyPassword({ ...config, ...settings }, 'jsmith', PASSWORD)).resolves.toEqual({
      status: 'unreachable',
    });
    expect(ldap.options).toHaveLength(0);
  });

  it('logs one line with the error name and code, without password or name', async () => {
    ldap.bind.mockRejectedValue(failWith('ECONNREFUSED'));
    await verifyPassword(config, 'jsmith', PASSWORD);
    expect(log.mock.calls).toEqual([['[Directory] unreachable: name=Error code=ECONNREFUSED']]);
  });
});

describe('certificate settings', () => {
  it('always verifies against the URL host, adding the saved CA to the built-in roots', async () => {
    await verifyPassword({ ...config, caCertificate: 'CUSTOM PEM' }, 'jsmith', PASSWORD);
    const options = ldap.options[0].tlsOptions;
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.servername).toBe('dc.example.com');
    expect(options.ca).toEqual([...rootCertificates, 'CUSTOM PEM']);

    const certificate = { subject: { CN: 'other.example.com' }, subjectaltname: 'DNS:other.example.com' };
    expect(options.checkServerIdentity('localhost', certificate as tls.PeerCertificate)).toMatchObject({
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
  });

  it('turns verification off only when trusting all certificates', async () => {
    await verifyPassword({ ...config, trustAllCertificates: true }, 'jsmith', PASSWORD);
    expect(ldap.options[0].tlsOptions.rejectUnauthorized).toBe(false);

    await verifyPassword({ ...startTlsConfig, trustAllCertificates: true }, 'jsmith', PASSWORD);
    expect(ldap.startTLS.mock.calls[0][0].rejectUnauthorized).toBe(false);
  });

  it('gives StartTLS the same checks, and no TLS options to the plain client', async () => {
    await verifyPassword({ ...startTlsConfig, url: 'ldap://192.0.2.10' }, 'jsmith', PASSWORD);
    // TLS options on the client would make ldapts treat ldap:// as already secure.
    expect(ldap.options[0]).not.toHaveProperty('tlsOptions');
    const options = ldap.startTLS.mock.calls[0][0];
    expect(options.rejectUnauthorized).toBe(true);
    expect(options).not.toHaveProperty('servername');
    expect(options).not.toHaveProperty('ca');
    const certificate = { subject: {}, subjectaltname: 'IP Address:192.0.2.10' };
    expect(options.checkServerIdentity('localhost', certificate as tls.PeerCertificate)).toBeUndefined();
    expect(ldap.startTLS.mock.invocationCallOrder[0]).toBeLessThan(ldap.bind.mock.invocationCallOrder[0]);
  });
});

describe('deadline', () => {
  it.each([
    ['StartTLS', () => ldap.startTLS.mockImplementation(never), startTlsConfig],
    ['sign-in', () => ldap.bind.mockImplementation(never), config],
  ])('gives up on a silent %s at the timeout and closes the connection', async (_label, arrange, settings) => {
    vi.useFakeTimers();
    arrange();
    ldap.unbind.mockImplementation(never);
    const result = verifyPassword(settings, 'jsmith', PASSWORD);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual({ status: 'unreachable' });
    expect(ldap.unbind).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
  });

  it('does not bind when StartTLS finishes after the deadline, and swallows late errors', async () => {
    vi.useFakeTimers();
    ldap.startTLS.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    const result = verifyPassword(startTlsConfig, 'jsmith', PASSWORD);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toEqual({ status: 'unreachable' });
    expect(ldap.bind).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
  });

  it('keeps an accepted password accepted when the lookup runs out of time', async () => {
    vi.useFakeTimers();
    ldap.search.mockImplementation(never);
    const result = verifyPassword(config, 'jsmith', PASSWORD);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual({ status: 'accepted' });
    expect(ldap.unbind).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });
});

describe('reconnecting, against the real ldapts client', () => {
  /** A server that hangs up on every request, counting the connections made. */
  async function hangUpServer() {
    const counter = { connections: 0 };
    const server = net.createServer((socket) => {
      counter.connections += 1;
      socket.on('data', () => socket.destroy());
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `ldap://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, counter, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  async function bindTwice(options: any) {
    const { Client } = await vi.importActual<typeof import('ldapts')>('ldapts');
    const client = new Client(options);
    await expect(client.bind('cn=a', 'x')).rejects.toThrow('Connection closed');
    const second = await client.bind('cn=a', 'x').catch((error: Error) => error.message);
    await client.unbind();
    return second;
  }

  it('would open a second, unencrypted connection by itself', async () => {
    const server = await hangUpServer();
    await bindTwice({ url: server.url });
    expect(server.counter.connections).toBe(2);
    await server.close();
  });

  it('is refused that second connection by the options the gateway passes', async () => {
    const server = await hangUpServer();
    await verifyPassword({ ...startTlsConfig, url: server.url }, 'jsmith', PASSWORD);
    await expect(bindTwice(ldap.options[0])).resolves.toBe('The directory connection was lost');
    expect(server.counter.connections).toBe(1);
    await server.close();
  });
});
