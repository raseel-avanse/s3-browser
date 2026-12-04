import { describe, it, expect } from 'vitest';
import { uploadErrorMessage, s3UploadErrorMessage, UNKNOWN_UPLOAD_ERROR } from './upload-errors';

describe('uploadErrorMessage', () => {
  it('passes through a real message', () => {
    expect(uploadErrorMessage(new Error('Not authorized.'))).toBe('Not authorized.');
    expect(uploadErrorMessage({ success: false, message: 'too big' })).toBe('too big');
    expect(uploadErrorMessage('plain text')).toBe('plain text');
  });

  it.each([undefined, null, '', '   ', new Error(''), {}, { message: 42 }, 0])(
    'never returns an empty reason for %j',
    (value) => {
      expect(uploadErrorMessage(value)).toBe(UNKNOWN_UPLOAD_ERROR);
    }
  );
});

describe('s3UploadErrorMessage', () => {
  it('maps known S3 errors to actionable text', () => {
    expect(s3UploadErrorMessage({ name: 'AccessDenied' })).toMatch(/Access Denied/);
    expect(s3UploadErrorMessage({ name: 'InvalidAccessKeyId' })).toMatch(/keys were rejected/);
    expect(s3UploadErrorMessage({ Code: 'ExpiredToken' })).toMatch(/expired/);
    expect(s3UploadErrorMessage({ name: 'NoSuchBucket' })).toMatch(/no longer exists/);
  });

  it('hides raw network and SDK details', () => {
    const msg = s3UploadErrorMessage(Object.assign(new Error('connect ECONNREFUSED 10.0.3.7:443'), { code: 'ECONNREFUSED' }));
    expect(msg).not.toMatch(/ECONNREFUSED|10\.0\.3\.7/);
    expect(msg).toMatch(/Upload to S3 failed/);
  });
});
