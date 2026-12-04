import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: null as null | { id: number; username: string; role: string },
  hasAccess: false,
  bucket: null as null | Record<string, unknown>,
  audit: vi.fn(),
  s3Ctor: vi.fn(),
}));

vi.mock('./session', () => ({ getCurrentUserOptional: async () => mocks.user }));
vi.mock('./db', () => ({ query: async () => ({ rows: [{ ok: mocks.hasAccess }] }) }));
vi.mock('./buckets', () => ({ getBucketById: async () => mocks.bucket }));
vi.mock('./audit', () => ({ createAuditLog: mocks.audit }));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    constructor(opts: unknown) { mocks.s3Ctor(opts); }
  },
}));

import { resolveBucketAccess, NotAuthorizedError } from './s3-authz';

const storedBucket = {
  id: 5,
  user_id: 99,
  alias: 'KYC',
  bucket_name: 'kyc-docs',
  region: 'ap-south-1',
  root_folder: 'kyc',
  access_key_id: 'AKIASTORED',
  secret_access_key: 'stored-secret',
  session_token: undefined,
  is_active: true,
};

function as(role: string) {
  mocks.user = { id: 1, username: `u-${role}`, role };
}

beforeEach(() => {
  mocks.user = null;
  mocks.hasAccess = true;
  mocks.bucket = { ...storedBucket };
  mocks.audit.mockReset();
  mocks.s3Ctor.mockReset();
});

describe('resolveBucketAccess', () => {
  it('denies callers with no session and audits it', async () => {
    await expect(resolveBucketAccess('5', 'read')).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 's3.read.denied', status: 'failure', details: expect.objectContaining({ reason: 'no_session' }) })
    );
    expect(mocks.s3Ctor).not.toHaveBeenCalled();
  });

  it.each(['', '0', '-1', 'abc', '1e1', '5 OR 1=1', '1.5'])('rejects malformed bucket id %j', async (id) => {
    as('admin');
    await expect(resolveBucketAccess(id, 'read')).rejects.toBeInstanceOf(NotAuthorizedError);
  });

  it('lets a viewer read but not upload', async () => {
    as('viewer');
    await expect(resolveBucketAccess('5', 'read')).resolves.toBeTruthy();
    await expect(resolveBucketAccess('5', 'upload')).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ reason: 'insufficient_role' }) })
    );
  });

  it.each(['uploader', 'bucket-creator', 'admin'])('lets %s upload', async (role) => {
    as(role);
    await expect(resolveBucketAccess('5', 'upload')).resolves.toBeTruthy();
  });

  it('denies a non-admin who neither owns nor is assigned the bucket', async () => {
    as('uploader');
    mocks.hasAccess = false;
    await expect(resolveBucketAccess('5', 'read')).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ reason: 'no_bucket_access' }) })
    );
  });

  it('lets an admin through without an ownership or assignment row', async () => {
    as('admin');
    mocks.hasAccess = false;
    await expect(resolveBucketAccess('5', 'read')).resolves.toBeTruthy();
  });

  it('denies inactive and missing buckets with the same message', async () => {
    as('admin');
    mocks.bucket = { ...storedBucket, is_active: false };
    const inactive = await resolveBucketAccess('5', 'read').catch((e) => e);
    mocks.bucket = null;
    const missing = await resolveBucketAccess('5', 'read').catch((e) => e);
    expect(inactive).toBeInstanceOf(NotAuthorizedError);
    expect(missing).toBeInstanceOf(NotAuthorizedError);
    expect(inactive.message).toBe(missing.message);
  });

  it('builds the S3 client from the stored, server-side credentials', async () => {
    as('viewer');
    const ctx = await resolveBucketAccess(5, 'read');
    expect(ctx.root).toBe('kyc/');
    expect(ctx.bucket.bucket_name).toBe('kyc-docs');
    expect(mocks.s3Ctor).toHaveBeenCalledWith({
      region: 'ap-south-1',
      credentials: { accessKeyId: 'AKIASTORED', secretAccessKey: 'stored-secret', sessionToken: undefined },
    });
  });
});
