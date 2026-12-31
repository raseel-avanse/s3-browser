/**
 * Move every active bucket of one user to another. Works on ids only: no
 * credential column is read, so none can reach a response or the audit log.
 */

import { transaction } from './db';
import { createAuditLog } from './audit';
import { lockAccounts, type AccountResult, type Actor } from './users';

const refused = (status: number, error: string) => ({ ok: false, status, error }) as const;

export async function transferBuckets(
  sourceId: number,
  recipientId: number,
  actor: Actor
): Promise<AccountResult<{ count: number }>> {
  if (sourceId === recipientId) {
    return refused(400, 'Choose a different user as the new owner');
  }

  let outcome: AccountResult<{ count: number; from: string; to: string }>;
  try {
    outcome = await transaction(async (client) => {
      const locked = await lockAccounts(client, [sourceId, recipientId]);
      const source = locked.find((u) => u.id === sourceId);
      const recipient = locked.find((u) => u.id === recipientId);

      if (!source) return refused(404, 'User not found');
      if (!recipient) return refused(400, 'The new owner does not exist');
      if (!recipient.is_active || (recipient.role !== 'bucket-creator' && recipient.role !== 'admin')) {
        return refused(400, 'The new owner must be an active bucket creator or admin');
      }

      const moved = await client.query<{ id: number }>(
        `UPDATE buckets SET user_id = $2, updated_at = NOW()
         WHERE user_id = $1 AND is_active = true
         RETURNING id`,
        [sourceId, recipientId]
      );
      const bucketIds = moved.rows.map((row) => row.id);

      // The new owner needs no share of a bucket they now own.
      await client.query('DELETE FROM bucket_assignments WHERE user_id = $1 AND bucket_id = ANY($2::int[])', [
        recipientId,
        bucketIds,
      ]);

      return { ok: true, count: bucketIds.length, from: source.username, to: recipient.username } as const;
    });
  } catch (error) {
    console.error('Transfer buckets error:', error);
    return refused(500, 'Failed to transfer buckets');
  }

  if (!outcome.ok) return outcome;

  await createAuditLog({
    user_id: actor.id,
    username: actor.username,
    action: 'bucket.transferred',
    resource_type: 'user',
    resource_id: sourceId.toString(),
    details: { from_username: outcome.from, to_username: outcome.to, bucket_count: outcome.count },
    status: 'success',
  });

  return { ok: true, count: outcome.count };
}
