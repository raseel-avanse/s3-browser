'use server';

import { getCurrentUserOptional } from '@/lib/session';
import { createAuditLog } from '@/lib/audit';

// Server Actions can be called with any argument, so the action name is checked
// at run time: a signed-in user must not be able to forge other entries.
const BUCKET_EVENTS = ['bucket.created', 'bucket.updated', 'bucket.deleted'];
const ASSIGNMENT_EVENTS = ['bucket.assigned', 'bucket.unassigned'];

export async function recordBucketEvent(
  action: 'bucket.created' | 'bucket.updated' | 'bucket.deleted',
  bucketId: string,
  details: Record<string, any>
): Promise<void> {
  const user = await getCurrentUserOptional();
  if (!user || !BUCKET_EVENTS.includes(action)) return;

  await createAuditLog({
    user_id: user.id,
    username: user.username,
    action,
    resource_type: 'bucket',
    resource_id: bucketId,
    details,
    status: 'success',
  });
}

export async function recordBucketAssignment(
  bucketId: string,
  bucketName: string,
  targetUsername: string,
  action: 'bucket.assigned' | 'bucket.unassigned'
): Promise<void> {
  const user = await getCurrentUserOptional();
  if (!user || !ASSIGNMENT_EVENTS.includes(action)) return;

  await createAuditLog({
    user_id: user.id,
    username: user.username,
    action,
    resource_type: 'bucket',
    resource_id: bucketId,
    details: { bucket_name: bucketName, target_username: targetUsername },
    status: 'success',
  });
}
