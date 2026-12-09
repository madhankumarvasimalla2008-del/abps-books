import { NextRequest } from 'next/server';
import { ordersService } from '@/server/services/orders.service';
import { createOrderSchema } from '@/server/validation/orders';
import { extractAuthContext, requireAuth } from '@/server/auth/guard';
import { handleApiError, successResponse } from '@/server/utils/api-response';

const quoteSchema = createOrderSchema.pick({ items: true });

/** Server-calculated checkout summary (same pricing as order creation). Writes nothing. */
export async function POST(req: NextRequest) {
  try {
    requireAuth(await extractAuthContext(req));
    const { items } = quoteSchema.parse(await req.json());
    return successResponse(await ordersService.quoteOrder(items), 200);
  } catch (error) {
    return handleApiError(error);
  }
}
