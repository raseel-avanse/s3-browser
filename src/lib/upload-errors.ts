/**
 * Error text for uploads. Kept free of server/DB imports so both the upload
 * dialog (client) and `uploadObject` (server) can use it, and so it can be
 * unit-tested directly.
 */

/** Shown when a failure carries no usable message, so a file is never marked failed without a reason. */
export const UNKNOWN_UPLOAD_ERROR =
  'Upload failed and the server gave no reason. Try again, or ask an admin to check the server logs.';

/** A non-empty message for any thrown value or failed result. */
export function uploadErrorMessage(err: unknown): string {
  const raw =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && 'message' in err
        ? (err as { message?: unknown }).message
        : undefined;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : UNKNOWN_UPLOAD_ERROR;
}

/**
 * Turn an S3/SDK error into a message that is safe to show a user. Raw SDK
 * errors can carry hostnames, ports, ARNs or key ids, so unknown errors get a
 * generic message and the detail stays in the server log.
 */
export function s3UploadErrorMessage(err: unknown): string {
  const e = (err ?? {}) as { name?: string; Code?: string; code?: string };
  const name = e.name || e.Code || e.code || '';
  switch (name) {
    case 'AccessDenied':
      return "S3 refused the upload (Access Denied). Check that the bucket's AWS keys allow s3:PutObject.";
    case 'InvalidAccessKeyId':
    case 'SignatureDoesNotMatch':
      return "The bucket's stored AWS keys were rejected by S3. An admin needs to update them.";
    case 'ExpiredToken':
    case 'TokenRefreshRequired':
      return "The bucket's AWS session token has expired. An admin needs to update it.";
    case 'NoSuchBucket':
      return 'The S3 bucket no longer exists or is in a different region.';
    case 'PermanentRedirect':
    case 'AuthorizationHeaderMalformed':
      return "The bucket is in a different region than configured. Check the bucket's region.";
    case 'EntityTooLarge':
      return 'S3 rejected the file as too large.';
    default:
      return 'Upload to S3 failed. Try again, or ask an admin to check the server logs.';
  }
}
