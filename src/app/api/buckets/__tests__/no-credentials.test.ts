import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ role: 'viewer' }));

const secretRow = (id: number) => ({
  id, user_id: 1, alias: `b${id}`, bucket_name: `bucket-${id}`, region: 'ap-south-1',
  access_key_id: 'AKIALEAK', secret_access_key: 'LEAKED-SECRET', session_token: 'LEAKED-TOKEN',
  is_active: true,
});

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'session' }) }),
}));
vi.mock('@/lib/auth', () => ({
  validateSession: async () => ({ id: 1, username: 'u', role: mocks.role }),
}));
vi.mock('@/lib/buckets', () => ({
  getAllBuckets: async () => [secretRow(1), secretRow(2)],
  getBucketsByUserId: async () => [secretRow(1)],
  getBucketsAssignedToUser: async () => [{ ...secretRow(2), is_owned: false, permission: 'read' }],
  getBucketById: async (id: number) => secretRow(id),
  createBucket: async () => secretRow(3),
  updateBucket: async () => secretRow(1),
  deleteBucket: async () => true,
  getBucketCount: async () => 1,
}));

import { GET as listBuckets, POST as createBucket } from '../route';
import { GET as getBucket, PATCH as patchBucket } from '../[id]/route';

function assertNoSecrets(body: string) {
  expect(body).not.toContain('AKIALEAK');
  expect(body).not.toContain('LEAKED-SECRET');
  expect(body).not.toContain('LEAKED-TOKEN');
  expect(body).not.toMatch(/"(access_key_id|secret_access_key|session_token)"/);
}

const req = (body?: unknown) => ({ json: async () => body }) as any;
const params = { params: Promise.resolve({ id: '1' }) };

beforeEach(() => { mocks.role = 'viewer'; });

describe('bucket API responses never contain AWS credentials', () => {
  it.each(['viewer', 'admin'])('GET /api/buckets as %s', async (role) => {
    mocks.role = role;
    const res = await listBuckets(req());
    const text = await res.text();
    assertNoSecrets(text);
    const { buckets } = JSON.parse(text);
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets.every((b: any) => b.has_credentials === true)).toBe(true);
  });

  it('GET /api/buckets/:id', async () => {
    const res = await getBucket(req(), params);
    assertNoSecrets(await res.text());
  });

  it('POST /api/buckets', async () => {
    mocks.role = 'uploader';
    const res = await createBucket(req({ alias: 'a', bucket_name: 'b', region: 'r', access_key_id: 'AKIALEAK' }));
    expect(res.status).toBe(201);
    assertNoSecrets(await res.text());
  });

  it('PATCH /api/buckets/:id', async () => {
    const res = await patchBucket(req({ alias: 'renamed' }), params);
    assertNoSecrets(await res.text());
  });
});
