'use server';

import { S3Client, ListObjectsV2Command, GetObjectCommand, ListObjectsV2CommandOutput, _Object, GetObjectCommandOutput } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import JSZip from "jszip";
import { createAuditLog } from "@/lib/audit";
import { resolveBucketAccess, NotAuthorizedError } from "@/lib/s3-authz";
import { assertReadableWithinRoot, assertWithinRoot, UnsafeKeyError } from "@/lib/s3-keys";
import { s3UploadErrorMessage } from "@/lib/upload-errors";
import { effectiveMaxUploadSize } from "@/lib/upload-limits";
import { scanBuffer } from "@/lib/malware-scan";
import { markObjectUnscanned, clearUnscannedFlag, getUnscannedKeys, markObjectClean, clearCleanFlag, getCleanKeys } from "@/lib/scan-status";

/**
 * Every action here takes a bucket ID, never a bucket config. The server
 * checks the caller's session, role and access to that bucket, then loads and
 * decrypts the bucket's credentials itself (see `resolveBucketAccess`).
 * Decrypted AWS keys never travel to or from the browser.
 */

/** Turn an authorization or key error into a message that is safe to show. */
function safeMessage(error: unknown, fallback: string): string {
  if (error instanceof NotAuthorizedError) return error.message;
  if (error instanceof UnsafeKeyError) return 'Invalid object path.';
  return fallback;
}

export async function listObjects(
  bucketId: string,
  prefix: string,
  options?: { limit?: number; continuationToken?: string }
): Promise<{
  folders: { Prefix: string }[];
  files: { Key?: string; LastModified?: Date; Size?: number; scanStatus?: 'unscanned' | 'clean' }[];
  nextContinuationToken?: string;
  isComplete: boolean;
}> {
  const { s3Client, bucket, root } = await resolveBucketAccess(bucketId, 'read');
  assertReadableWithinRoot(root, prefix);
  const folders: { Prefix: string }[] = [];
  const files: { Key?: string; LastModified?: Date; Size?: number; scanStatus?: 'unscanned' | 'clean' }[] = [];
  let continuationToken: string | undefined = options?.continuationToken;

  do {
    const command = new ListObjectsV2Command({
      Bucket: bucket.bucket_name,
      Prefix: prefix,
      Delimiter: "/",
      ContinuationToken: continuationToken,
      ...(options?.limit !== undefined ? { MaxKeys: options.limit } : {}),
    });
    const response = await s3Client.send(command);

    for (const p of response.CommonPrefixes || []) {
      if (p.Prefix) folders.push({ Prefix: p.Prefix });
    }
    for (const c of response.Contents || []) {
      if (c.Key !== prefix && (c.Size ?? 0) > 0) {
        files.push({ Key: c.Key, LastModified: c.LastModified, Size: c.Size });
      }
    }

    continuationToken = response.NextContinuationToken;

    // When a limit is set, only fetch one page then return
    if (options?.limit !== undefined) break;
  } while (continuationToken);

  // Annotate files with their malware-scan status: 'unscanned' (fail-open) or
  // 'clean' (scanned OK). Files in neither set are left undefined (unknown).
  if (files.length > 0) {
    try {
      const keys = files.map((f) => f.Key).filter((k): k is string => !!k);
      const [unscanned, clean] = await Promise.all([
        getUnscannedKeys(bucket.id, keys),
        getCleanKeys(bucket.id, keys),
      ]);
      if (unscanned.size > 0 || clean.size > 0) {
        for (const f of files) {
          if (!f.Key) continue;
          if (unscanned.has(f.Key)) f.scanStatus = 'unscanned';
          else if (clean.has(f.Key)) f.scanStatus = 'clean';
        }
      }
    } catch (e) {
      console.error('[listObjects] Failed to load scan status:', e);
    }
  }

  return { folders, files, nextContinuationToken: continuationToken, isComplete: !continuationToken };
}

/**
 * Check that the stored credentials for a bucket can list it. Credentials are
 * read from the database, never supplied by the caller.
 */
export async function testBucketConnection(bucketId: string): Promise<{ success: boolean; message: string }> {
  let bucketName = '';
  let region = '';
  try {
    const { s3Client, bucket, root } = await resolveBucketAccess(bucketId, 'test-connection');
    bucketName = bucket.bucket_name;
    region = bucket.region;

    const command = new ListObjectsV2Command({
      Bucket: bucket.bucket_name,
      MaxKeys: 1,
      ...(root ? { Prefix: root } : {}),
    });

    await s3Client.send(command);

    return { success: true, message: "Connection successful!" };
  } catch (error: any) {
    let errorMessage = "An unknown error occurred.";

    if (error instanceof NotAuthorizedError) {
      errorMessage = error.message;
    } else if (error.name === 'NoSuchBucket') {
      errorMessage = `Bucket "${bucketName}" does not exist in region "${region}".`;
    } else if (error.name === 'InvalidAccessKeyId' || error.name === 'SignatureDoesNotMatch') {
      errorMessage = "Invalid AWS Access Key ID or Secret Access Key.";
    } else if (error.code === 'PermanentRedirect' || error.name === 'PermanentRedirect') {
      errorMessage = `The bucket is in a different region. Please verify the bucket's region.`;
    } else if (error.name === 'AccessDenied' || error.Code === 'AccessDenied') {
        errorMessage = `Access Denied. If this is a public bucket, leave credentials empty. Otherwise, please check your credentials and bucket permissions.`;
    } else {
       errorMessage = "Failed to connect to S3.";
    }

    console.error("S3 Connection Error:", error);
    return { success: false, message: errorMessage };
  }
}

export async function getObjectUrl(bucketId: string, key: string): Promise<string> {
  const { s3Client, bucket, root, user } = await resolveBucketAccess(bucketId, 'read');
  assertReadableWithinRoot(root, key);
  const command = new GetObjectCommand({ Bucket: bucket.bucket_name, Key: key });
  const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 }); // URL expires in 1 hour
  await createAuditLog({
    user_id: user?.id,
    username: user?.username,
    action: 'file.download',
    resource_type: 's3_object',
    resource_id: key,
    details: { bucket: bucket.bucket_name, key, method: 'presigned_url' },
    status: 'success',
  });
  return url;
}

export async function getObjectContent(
  bucketId: string,
  key: string
): Promise<{ base64: string; contentType: string }> {
  const { s3Client, bucket, root, user } = await resolveBucketAccess(bucketId, 'read');
  assertReadableWithinRoot(root, key);
  const command = new GetObjectCommand({ Bucket: bucket.bucket_name, Key: key });
  const response = await s3Client.send(command);
  const buffer = await streamToBuffer(response.Body);
  const base64 = buffer.toString("base64");
  const contentType = response.ContentType || "application/octet-stream";
  await createAuditLog({
    user_id: user?.id,
    username: user?.username,
    action: 'file.download',
    resource_type: 's3_object',
    resource_id: key,
    details: { bucket: bucket.bucket_name, key, method: 'content', content_type: contentType },
    status: 'success',
  });
  return { base64, contentType };
}

async function streamToBuffer(stream: GetObjectCommandOutput['Body']): Promise<Buffer> {
    if (!stream) {
        return Buffer.alloc(0);
    }
    const byteArray = await stream.transformToByteArray();
    return Buffer.from(byteArray);
}

export async function getFolderContentsAsZip(bucketId: string, prefix: string): Promise<string> {
    const { s3Client, bucket, root, user } = await resolveBucketAccess(bucketId, 'read');
    assertReadableWithinRoot(root, prefix);
    const zip = new JSZip();
    let continuationToken: string | undefined = undefined;

    do {
        const command = new ListObjectsV2Command({
            Bucket: bucket.bucket_name,
            Prefix: prefix,
            ContinuationToken: continuationToken,
        });
        const response: ListObjectsV2CommandOutput = await s3Client.send(command);

        if (response.Contents) {
            for (const item of response.Contents) {
                if (item.Key && item.Size! > 0) { // Don't add empty objects (like folders)
                    const getObjectCmd = new GetObjectCommand({ Bucket: bucket.bucket_name, Key: item.Key });
                    const objectResponse = await s3Client.send(getObjectCmd);

                    if (objectResponse.Body) {
                        const buffer = await streamToBuffer(objectResponse.Body);
                        // Make sure the path in zip is relative to the folder being downloaded
                        const relativePath = item.Key.replace(prefix, "");
                        zip.file(relativePath, buffer);
                    }
                }
            }
        }
        continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    const content = await zip.generateAsync({ type: "base64" });
    await createAuditLog({
      user_id: user?.id,
      username: user?.username,
      action: 'file.download.folder',
      resource_type: 's3_object',
      resource_id: prefix,
      details: { bucket: bucket.bucket_name, prefix },
      status: 'success',
    });
    return content;
}

async function fetchAllObjectKeys(s3Client: S3Client, bucket: string, prefix: string): Promise<_Object[]> {
    let allObjects: _Object[] = [];
    let continuationToken: string | undefined = undefined;

    do {
        const command = new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
        });
        const response: ListObjectsV2CommandOutput = await s3Client.send(command);
        if (response.Contents) {
            allObjects = allObjects.concat(response.Contents);
        }
        continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return allObjects;
}

export async function getItemsAsZip(bucketId: string, items: {key: string, type: 'file' | 'folder'}[]): Promise<string> {
    const { s3Client, bucket, root, user } = await resolveBucketAccess(bucketId, 'read');
    if (!Array.isArray(items) || items.length === 0) throw new UnsafeKeyError('No items selected.');
    for (const item of items) assertReadableWithinRoot(root, item?.key);
    const zip = new JSZip();

    // Find the common base path for all selected items
    const allPaths = items.map(item => item.key);
    const commonPrefix = allPaths.reduce((a, b) => {
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        return a.substring(0, i);
    }).replace(/[^/]*$/, ''); // a.k.a dirname

    for (const item of items) {
        if (item.type === 'folder') {
            const objectsInFolder = await fetchAllObjectKeys(s3Client, bucket.bucket_name, item.key);
            for (const obj of objectsInFolder) {
                 if (obj.Key && obj.Size! > 0) {
                    const getObjectCmd = new GetObjectCommand({ Bucket: bucket.bucket_name, Key: obj.Key });
                    const objectResponse = await s3Client.send(getObjectCmd);
                    if (objectResponse.Body) {
                        const buffer = await streamToBuffer(objectResponse.Body);
                        const zipPath = obj.Key.replace(commonPrefix, '');
                        zip.file(zipPath, buffer);
                    }
                }
            }
        } else { // It's a file
            if (item.key) {
                const getObjectCmd = new GetObjectCommand({ Bucket: bucket.bucket_name, Key: item.key });
                const objectResponse = await s3Client.send(getObjectCmd);
                 if (objectResponse.Body) {
                    const buffer = await streamToBuffer(objectResponse.Body);
                    const zipPath = item.key.replace(commonPrefix, '');
                    zip.file(zipPath, buffer);
                }
            }
        }
    }

    const content = await zip.generateAsync({ type: "base64" });
    await createAuditLog({
      user_id: user?.id,
      username: user?.username,
      action: 'file.download.batch',
      resource_type: 's3_object',
      resource_id: bucket.bucket_name,
      details: {
        bucket: bucket.bucket_name,
        item_count: items.length,
        keys: items.map(i => i.key),
      },
      status: 'success',
    });
    return content;
}

export async function uploadObject(
    bucketId: string,
    file: File,
    key: string,
): Promise<{ success: boolean; message: string }> {
    try {
        const { s3Client, bucket, root, user } = await resolveBucketAccess(bucketId, 'upload');
        assertWithinRoot(root, key);

        // Validate file size against the bucket's configured limit (default
        // 10MB). The limit comes from the database, not the client.
        const maxSize = effectiveMaxUploadSize(bucket.max_upload_size);
        if (file.size > maxSize) {
            return {
                success: false,
                message: `File size (${(file.size / (1024 * 1024)).toFixed(2)}MB) exceeds the ${(maxSize / (1024 * 1024)).toFixed(0)}MB limit for this bucket.`
            };
        }

        // Convert File to ArrayBuffer
        const arrayBuffer = await file.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        // Malware scan BEFORE upload. Infected files are rejected outright;
        // if the scanner is unavailable we fail open (see scanBuffer).
        const scan = await scanBuffer(buffer);
        if (scan.status === 'infected') {
            await createAuditLog({
              user_id: user?.id,
              username: user?.username,
              action: 'file.upload.blocked',
              resource_type: 's3_object',
              resource_id: key,
              details: {
                bucket: bucket.bucket_name,
                key,
                size_bytes: file.size,
                reason: 'malware_detected',
                viruses: scan.viruses ?? [],
              },
              status: 'failure',
            });
            const names = scan.viruses?.length ? ` (${scan.viruses.join(', ')})` : '';
            return {
                success: false,
                message: `File "${file.name}" failed the malware scan${names} and was not uploaded.`,
            };
        }

        // Use lib-storage's Upload (not a plain PutObjectCommand) so the SDK
        // always sees a definite content length/multipart upload — a bare
        // PutObjectCommand can end up with the body treated as a stream of
        // unknown length (logged as an SDK warning) depending on how the
        // buffer was produced, and silently falls back to slower chunked
        // transfer encoding.
        const upload = new Upload({
            client: s3Client,
            params: {
                Bucket: bucket.bucket_name,
                Key: key,
                Body: buffer,
                ContentType: file.type || 'application/octet-stream',
            },
        });

        await upload.done();

        // Track scan status so the browser can flag files. The unscanned and
        // clean records are mutually exclusive — a re-upload flips one to the
        // other, so we always clear the opposite flag.
        try {
            if (scan.status === 'unscanned') {
                await markObjectUnscanned(bucket.id, key, scan.error);
                await clearCleanFlag(bucket.id, key);
            } else {
                await markObjectClean(bucket.id, key);
                await clearUnscannedFlag(bucket.id, key);
            }
        } catch (e) {
            console.error('[Upload] Failed to record scan status:', e);
        }
        if (scan.status === 'unscanned') {
            console.warn(`[Upload] Object uploaded WITHOUT malware scan (fail-open): ${bucket.bucket_name}/${key} — ${scan.error ?? 'scanner unavailable'}`);
        }

        await createAuditLog({
          user_id: user?.id,
          username: user?.username,
          action: 'file.upload',
          resource_type: 's3_object',
          resource_id: key,
          details: {
            bucket: bucket.bucket_name,
            key,
            size_bytes: file.size,
            content_type: file.type || 'application/octet-stream',
            scan_status: scan.status,
            ...(scan.status === 'unscanned' ? { scan_error: scan.error } : {}),
          },
          status: 'success',
        });

        return {
            success: true,
            message:
              scan.status === 'unscanned'
                ? `File "${file.name}" uploaded, but could not be malware-scanned.`
                : `File "${file.name}" uploaded successfully.`,
        };
    } catch (error: any) {
        if (!(error instanceof NotAuthorizedError) && !(error instanceof UnsafeKeyError)) {
            console.error("Upload error:", error);
        }
        // Raw SDK errors can expose hostnames, ports or key ids, so map them
        // to a safe, always non-empty message. Details stay in the server log.
        return {
            success: false,
            message: safeMessage(error, s3UploadErrorMessage(error)),
        };
    }
}
