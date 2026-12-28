import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/admin-guard';
import { transferBuckets } from '@/lib/bucket-transfer';

// POST /api/users/:id/transfer-buckets - Move a user's buckets (admin only)
// Body: { recipientId: number }
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireAdminApi();
    if (!auth.ok) return auth.response;

    const { id } = await params;
    const userId = parseInt(id, 10);

    if (isNaN(userId)) {
      return NextResponse.json({ error: 'Invalid user ID' }, { status: 400 });
    }

    const body = await request.json();
    const recipientId = body?.recipientId;

    if (!Number.isInteger(recipientId) || recipientId <= 0) {
      return NextResponse.json({ error: 'A new owner is required' }, { status: 400 });
    }

    const result = await transferBuckets(userId, recipientId, auth.user);

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({ success: true, count: result.count });
  } catch (error) {
    console.error('Transfer buckets error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
