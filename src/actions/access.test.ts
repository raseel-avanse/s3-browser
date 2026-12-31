import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: null as null | { id: number; username: string; role: string },
  audit: vi.fn(),
  setLogo: vi.fn(),
  deleteLogo: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getCurrentUserOptional: async () => mocks.user }));
vi.mock('@/lib/audit', () => ({ createAuditLog: mocks.audit }));
vi.mock('@/lib/settings', () => ({
  getLogoRecord: async () => null,
  setLogoRecord: mocks.setLogo,
  deleteLogoRecord: mocks.deleteLogo,
}));

import { uploadLogo, removeLogo } from './logo';
import { recordBucketEvent, recordBucketAssignment } from './audit-record';

const admin = { id: 1, username: 'boss', role: 'admin' };
const viewer = { id: 2, username: 'vi', role: 'viewer' };

function logoForm() {
  const form = new FormData();
  form.append('logo', new File([new Uint8Array([1, 2, 3])], 'logo.png', { type: 'image/png' }));
  return form;
}

beforeEach(() => {
  mocks.user = null;
  mocks.audit.mockReset();
  mocks.setLogo.mockReset();
  mocks.deleteLogo.mockReset();
});

describe('logo actions', () => {
  it.each([
    ['no session', null],
    ['a non-admin', viewer],
  ])('refuse %s', async (_label, user) => {
    mocks.user = user;
    await expect(uploadLogo(logoForm())).resolves.toEqual({ success: false, error: 'Not authorized' });
    await expect(removeLogo()).resolves.toEqual({ success: false, error: 'Not authorized' });
    expect(mocks.setLogo).not.toHaveBeenCalled();
    expect(mocks.deleteLogo).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('record the admin from the session as the actor', async () => {
    mocks.user = admin;
    await expect(uploadLogo(logoForm())).resolves.toMatchObject({ success: true });
    await expect(removeLogo()).resolves.toEqual({ success: true });
    expect(mocks.setLogo).toHaveBeenCalledWith('image/png', expect.any(Buffer), 1);
    expect(mocks.audit.mock.calls.map(([e]) => [e.action, e.username])).toEqual([
      ['settings.logo_upload', 'boss'],
      ['settings.logo_remove', 'boss'],
    ]);
  });
});

describe('audit record actions', () => {
  it('record nothing without a signed-in user', async () => {
    await recordBucketEvent('bucket.created', '5', {});
    await recordBucketAssignment('5', 'b', 'vi', 'bucket.assigned');
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('record nothing for an action name outside the allowed list', async () => {
    mocks.user = viewer;
    await recordBucketEvent('user.deleted' as never, '5', {});
    await recordBucketEvent('bucket.assigned' as never, '5', {});
    await recordBucketAssignment('5', 'b', 'vi', 'login.success' as never);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('record allowed events under the session user', async () => {
    mocks.user = viewer;
    await recordBucketEvent('bucket.updated', '5', { alias: 'a' });
    await recordBucketAssignment('5', 'b', 'sam', 'bucket.unassigned');
    expect(mocks.audit.mock.calls.map(([e]) => [e.action, e.user_id])).toEqual([
      ['bucket.updated', 2],
      ['bucket.unassigned', 2],
    ]);
  });
});
