import { describe, it, expect } from 'vitest';
import { toPublicBucket, CREDENTIAL_FIELDS } from './bucket-public';

const row = {
  id: 7,
  user_id: 1,
  alias: 'Loans',
  bucket_name: 'loan-docs',
  region: 'ap-south-1',
  root_folder: 'kyc/',
  access_key_id: 'AKIAEXAMPLE',
  secret_access_key: 'super-secret',
  session_token: 'tok',
  is_active: true,
};

describe('toPublicBucket', () => {
  it('drops every credential field', () => {
    const pub = toPublicBucket(row) as Record<string, unknown>;
    for (const f of CREDENTIAL_FIELDS) expect(pub).not.toHaveProperty(f);
    const json = JSON.stringify(pub);
    expect(json).not.toContain('AKIAEXAMPLE');
    expect(json).not.toContain('super-secret');
    expect(json).not.toContain('"tok"');
  });

  it('keeps non-secret fields and reports which credentials exist', () => {
    const pub = toPublicBucket(row);
    expect(pub).toMatchObject({ id: 7, alias: 'Loans', bucket_name: 'loan-docs', root_folder: 'kyc/' });
    expect(pub.has_credentials).toBe(true);
    expect(pub.has_session_token).toBe(true);
  });

  it('reports false when keys are missing or only half set', () => {
    expect(toPublicBucket({ ...row, access_key_id: undefined, secret_access_key: undefined, session_token: undefined }))
      .toMatchObject({ has_credentials: false, has_session_token: false });
    expect(toPublicBucket({ ...row, secret_access_key: '' }).has_credentials).toBe(false);
  });
});
