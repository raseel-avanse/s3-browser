/**
 * Decisions shared by the account screens. Client-safe (no server imports).
 * These shape the interface only: the server re-checks every action.
 */

export type AccountSource = 'local' | 'ad';

export interface AccountSummary {
  id: number;
  username: string;
  source: AccountSource;
  role: 'viewer' | 'uploader' | 'bucket-creator' | 'admin';
  is_active: boolean;
  bucket_aliases: string[];
}

export const SOURCE_LABELS: Record<AccountSource, string> = { local: 'Local', ad: 'AD' };

/** Directory accounts have no password here: no change, reset or forced change. */
export function hasLocalPassword(source: AccountSource | undefined): boolean {
  return source !== 'ad';
}

/** Which row menu entries the Users page offers for `target`. */
export function rowActions(target: AccountSummary, currentUsername: string | undefined) {
  const isSelf = target.username === currentUsername;
  const isBuiltInAdmin = target.username === 'admin';
  return {
    changeRole: !isSelf && !isBuiltInAdmin,
    resetPassword: hasLocalPassword(target.source),
    transferBuckets: true,
    /** Offered but disabled when the user owns no active bucket. */
    canTransfer: target.bucket_aliases.length > 0,
    toggleStatus: !isSelf,
    remove: !isSelf && !isBuiltInAdmin,
  };
}

/** Who can receive the buckets of `sourceId`. */
export function eligibleRecipients<T extends AccountSummary>(users: T[], sourceId: number): T[] {
  return users.filter(
    (u) => u.id !== sourceId && u.is_active && (u.role === 'bucket-creator' || u.role === 'admin')
  );
}

export function bucketCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'bucket' : 'buckets'}`;
}

/**
 * What the delete dialog shows: a block when the user still owns buckets,
 * otherwise the list of consequences.
 */
export function deleteConfirmation(target: AccountSummary): { blocked: string | null; warnings: string[] } {
  const owned = target.bucket_aliases.length;
  if (owned > 0) {
    return {
      blocked: `${target.username} still owns ${bucketCountLabel(owned)}. Transfer them first.`,
      warnings: [],
    };
  }
  const warnings = [
    'Role and bucket assignments are not carried over.',
    'Soft-deleted buckets they own are removed for good.',
    'This cannot be undone.',
  ];
  if (target.source === 'ad') {
    warnings.push('This account is re-created at the next sign-in. To block the person, deactivate it instead.');
  }
  return { blocked: null, warnings };
}

/** Where a signed-in user with a pending password change must be sent, or null. */
export function pendingPasswordRedirect(
  user: { must_change_password?: boolean } | null,
  pathname: string
): string | null {
  if (!user?.must_change_password) return null;
  return pathname === '/change-password' || pathname === '/login' ? null : '/change-password';
}
