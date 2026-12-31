import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(),
  uploadDone: vi.fn(),
}));

vi.mock('@/lib/s3-authz', async () => {
  class NotAuthorizedError extends Error {
    constructor() { super('Not authorized.'); this.name = 'NotAuthorizedError'; }
  }
  return { resolveBucketAccess: mocks.resolve, NotAuthorizedError };
});
vi.mock('@/lib/audit', () => ({ createAuditLog: mocks.audit }));
vi.mock('@/lib/malware-scan', () => ({ scanBuffer: async () => ({ status: 'clean' }) }));
vi.mock('@/lib/scan-status', () => ({
  markObjectUnscanned: vi.fn(), clearUnscannedFlag: vi.fn(), getUnscannedKeys: async () => new Set(),
  markObjectClean: vi.fn(), clearCleanFlag: vi.fn(), getCleanKeys: async () => new Set(),
}));
vi.mock('@aws-sdk/lib-storage', () => ({
  Upload: class { done = mocks.uploadDone; },
}));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async () => 'https://signed' }));

import { listObjects, getObjectContent, getItemsAsZip, uploadObject, testBucketConnection } from './s3';
import { NotAuthorizedError } from '@/lib/s3-authz';

function grant(root = 'kyc/', maxUpload: number | null = null) {
  mocks.resolve.mockResolvedValue({
    user: { id: 1, username: 'u', role: 'uploader' },
    bucket: { id: 5, bucket_name: 'kyc-docs', region: 'ap-south-1', max_upload_size: maxUpload },
    s3Client: { send: mocks.send },
    root,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue({ CommonPrefixes: [], Contents: [] });
});

describe('S3 server actions take a bucket id, not credentials', () => {
  it('listObjects resolves the bucket server-side by id for a read', async () => {
    grant();
    await listObjects('5', 'kyc/');
    expect(mocks.resolve).toHaveBeenCalledWith('5', 'read');
    expect(mocks.send.mock.calls[0][0].input).toMatchObject({ Bucket: 'kyc-docs', Prefix: 'kyc/' });
  });

  it('ignores a client-supplied config object and fails closed', async () => {
    // An old client (or an attacker) passing a full config with keys must not
    // reach S3 with those keys: the object is treated as an opaque id.
    mocks.resolve.mockRejectedValue(new NotAuthorizedError());
    const forged = { id: '5', bucket: 'other', accessKeyId: 'AKIAEVIL', secretAccessKey: 'x' } as unknown as string;
    await expect(listObjects(forged, '')).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses to list outside the bucket root folder', async () => {
    grant('kyc/');
    await expect(listObjects('5', 'payroll/')).rejects.toThrow();
    await expect(listObjects('5', '')).rejects.toThrow();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses to download outside the root folder', async () => {
    grant('kyc/');
    await expect(getObjectContent('5', 'payroll/salaries.csv')).rejects.toThrow();
    await expect(getItemsAsZip('5', [{ key: 'kyc/a.pdf', type: 'file' }, { key: 'hr/b.pdf', type: 'file' }])).rejects.toThrow();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('propagates an authorization failure without touching S3', async () => {
    mocks.resolve.mockRejectedValue(new NotAuthorizedError());
    await expect(getObjectContent('5', 'kyc/a.pdf')).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe('uploadObject', () => {
  const file = () => new File([new Uint8Array([1, 2, 3])], 'a.pdf', { type: 'application/pdf' });

  it('asks for upload rights and returns a safe message when denied', async () => {
    mocks.resolve.mockRejectedValue(new NotAuthorizedError());
    const res = await uploadObject('5', file(), 'kyc/a.pdf');
    expect(mocks.resolve).toHaveBeenCalledWith('5', 'upload');
    expect(res).toEqual({ success: false, message: 'Not authorized.' });
    expect(mocks.uploadDone).not.toHaveBeenCalled();
  });

  it('rejects keys outside the root folder or with traversal segments', async () => {
    grant('kyc/');
    for (const key of ['payroll/a.pdf', 'kyc/../payroll/a.pdf', '/kyc/a.pdf']) {
      const res = await uploadObject('5', file(), key);
      expect(res).toEqual({ success: false, message: 'Invalid object path.' });
    }
    expect(mocks.uploadDone).not.toHaveBeenCalled();
  });

  it('uses the size limit stored on the bucket, not one from the client', async () => {
    grant('kyc/', 2); // 2 bytes
    const res = await uploadObject('5', file(), 'kyc/a.pdf');
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/exceeds/);
    expect(mocks.uploadDone).not.toHaveBeenCalled();
  });

  it('returns a safe message, not raw SDK text, when S3 fails', async () => {
    grant('kyc/');
    mocks.uploadDone.mockRejectedValueOnce(
      Object.assign(new Error('connect ECONNREFUSED 10.0.3.7:443'), { code: 'ECONNREFUSED' })
    );
    const res = await uploadObject('5', file(), 'kyc/a.pdf');
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/Upload to S3 failed/);
    expect(res.message).not.toMatch(/ECONNREFUSED|10\.0\.3\.7/);
  });

  it('uploads inside the root when authorized', async () => {
    grant('kyc/');
    const res = await uploadObject('5', file(), 'kyc/a.pdf');
    expect(res.success).toBe(true);
    expect(mocks.uploadDone).toHaveBeenCalledOnce();
  });
});

describe('testBucketConnection', () => {
  it('checks the stored credentials for a bucket id', async () => {
    grant('kyc/');
    const res = await testBucketConnection('5');
    expect(res.success).toBe(true);
    expect(mocks.resolve).toHaveBeenCalledWith('5', 'test-connection');
  });

  it('returns the generic denial for a bucket the caller cannot use', async () => {
    mocks.resolve.mockRejectedValue(new NotAuthorizedError());
    expect(await testBucketConnection('5')).toEqual({ success: false, message: 'Not authorized.' });
  });
});
