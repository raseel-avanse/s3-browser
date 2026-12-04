/**
 * The browser-safe view of a bucket.
 *
 * Decrypted AWS credentials must never be serialized to the client. Every API
 * response that returns bucket rows passes them through `toPublicBucket`,
 * which drops the credential fields and reports only whether they are set.
 *
 * Kept free of DB/session imports so it can be unit-tested directly.
 */

import type { Bucket } from './buckets';

/** Fields that hold secrets and must never leave the server. */
export const CREDENTIAL_FIELDS = ['access_key_id', 'secret_access_key', 'session_token'] as const;

export type PublicBucket = Omit<Bucket, (typeof CREDENTIAL_FIELDS)[number]> & {
  /** True when an access key and secret are stored for this bucket. */
  has_credentials: boolean;
  /** True when a session token (temporary STS/SSO credentials) is stored. */
  has_session_token: boolean;
};

export function toPublicBucket<T extends Partial<Bucket>>(
  bucket: T
): Omit<T, (typeof CREDENTIAL_FIELDS)[number]> & { has_credentials: boolean; has_session_token: boolean } {
  const { access_key_id, secret_access_key, session_token, ...rest } = bucket;
  return {
    ...rest,
    has_credentials: !!(access_key_id && secret_access_key),
    has_session_token: !!session_token,
  };
}
