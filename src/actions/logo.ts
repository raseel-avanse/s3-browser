'use server';

import { getCurrentUserOptional } from '@/lib/session';
import { createAuditLog } from '@/lib/audit';
import { getLogoRecord, setLogoRecord, deleteLogoRecord } from '@/lib/settings';

const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml', 'image/webp'];
const MAX_SIZE = 2 * 1024 * 1024; // 2MB

// Served by the /api/logo route handler (DB-backed).
const LOGO_PUBLIC_URL = '/api/logo';

/** The signed-in admin, or null. The actor is never taken from the client. */
async function currentAdmin() {
  const user = await getCurrentUserOptional();
  return user?.role === 'admin' ? user : null;
}

export async function uploadLogo(
  formData: FormData
): Promise<{ success: boolean; url?: string; error?: string }> {
  try {
    const user = await currentAdmin();
    if (!user) return { success: false, error: 'Not authorized' };

    const file = formData.get('logo') as File;
    if (!file || file.size === 0) return { success: false, error: 'No file provided' };

    if (!ALLOWED_TYPES.includes(file.type)) {
      return { success: false, error: 'Invalid file type. Use PNG, JPG, SVG or WebP.' };
    }
    if (file.size > MAX_SIZE) return { success: false, error: 'File too large. Max 2MB.' };

    const buffer = Buffer.from(await file.arrayBuffer());

    await setLogoRecord(file.type, buffer, user.id);

    await createAuditLog({
      user_id: user.id,
      username: user.username,
      action: 'settings.logo_upload',
      resource_type: 'settings',
      details: { content_type: file.type, size_kb: parseFloat((file.size / 1024).toFixed(1)) },
      status: 'success',
    });
    return { success: true, url: LOGO_PUBLIC_URL };
  } catch (err) {
    console.error('[Logo] Upload error:', err);
    return { success: false, error: 'Upload failed' };
  }
}

export async function getLogoUrl(): Promise<string | null> {
  try {
    const logo = await getLogoRecord();
    return logo ? LOGO_PUBLIC_URL : null;
  } catch {
    return null;
  }
}

export async function removeLogo(): Promise<{ success: boolean; error?: string }> {
  try {
    const user = await currentAdmin();
    if (!user) return { success: false, error: 'Not authorized' };

    await deleteLogoRecord();
    await createAuditLog({
      user_id: user.id,
      username: user.username,
      action: 'settings.logo_remove',
      resource_type: 'settings',
      status: 'success',
    });
    return { success: true };
  } catch (err) {
    console.error('[Logo] Remove error:', err);
    return { success: false, error: 'Remove failed' };
  }
}
