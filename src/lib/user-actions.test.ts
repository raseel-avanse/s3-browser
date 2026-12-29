import { describe, it, expect } from 'vitest';
import {
  deleteConfirmation,
  eligibleRecipients,
  hasLocalPassword,
  pendingPasswordRedirect,
  rowActions,
  type AccountSummary,
} from './user-actions';

function account(id: number, over: Partial<AccountSummary> = {}): AccountSummary {
  return { id, username: `user${id}`, source: 'local', role: 'viewer', is_active: true, bucket_aliases: [], ...over };
}

describe('rowActions', () => {
  it('offers no password actions for AD accounts', () => {
    expect(rowActions(account(2), 'boss').resetPassword).toBe(true);
    expect(rowActions(account(2, { source: 'ad' }), 'boss')).toMatchObject({
      resetPassword: false,
      changeRole: true,
      remove: true,
    });
    expect(hasLocalPassword('ad')).toBe(false);
  });

  it('protects your own row and the admin row', () => {
    expect(rowActions(account(1, { username: 'boss' }), 'boss')).toMatchObject({
      changeRole: false,
      toggleStatus: false,
      remove: false,
    });
    expect(rowActions(account(3, { username: 'admin' }), 'boss')).toMatchObject({
      changeRole: false,
      remove: false,
      toggleStatus: true,
      resetPassword: true,
    });
  });
});

describe('transfer and deletion', () => {
  it('offers only other active bucket creators and admins as new owners', () => {
    const users = [
      account(1, { role: 'admin' }),
      account(2, { role: 'bucket-creator' }),
      account(3, { role: 'bucket-creator', is_active: false }),
      account(4, { role: 'uploader' }),
      account(5),
    ];
    expect(eligibleRecipients(users, 1).map((u) => u.id)).toEqual([2]);
  });

  it('blocks deletion while buckets are owned and warns about AD re-creation', () => {
    expect(deleteConfirmation(account(2, { bucket_aliases: ['Reports', 'Archive'] }))).toEqual({
      blocked: 'user2 still owns 2 buckets. Transfer them first.',
      warnings: [],
    });
    const local = deleteConfirmation(account(2)).warnings.join(' ');
    expect(local).toContain('not carried over');
    expect(local).not.toContain('re-created');
    expect(deleteConfirmation(account(2, { source: 'ad' })).warnings.join(' ')).toContain('deactivate it instead');
  });
});

describe('pendingPasswordRedirect', () => {
  it('keeps a pending user on the change-password page', () => {
    const pending = { must_change_password: true };
    expect(pendingPasswordRedirect(pending, '/users')).toBe('/change-password');
    expect(pendingPasswordRedirect(pending, '/change-password')).toBeNull();
    expect(pendingPasswordRedirect({ must_change_password: false }, '/users')).toBeNull();
    expect(pendingPasswordRedirect(null, '/users')).toBeNull();
  });
});
