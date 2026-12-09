import { NextRequest } from 'next/server';
import { inventoryService } from '@/server/services/inventory.service';
import { adjustInventorySchema } from '@/server/validation/inventory';
import { extractAuthContext, requireAuth, requireRole } from '@/server/auth/guard';
import { handleApiError, successResponse } from '@/server/utils/api-response';

export async function POST(req: NextRequest) {
  try {
    const ctx = requireAuth(await extractAuthContext(req));
    requireRole(ctx, ['admin', 'branch_admin', 'warehouse']);

    const body = await req.json();
    const validatedData = adjustInventorySchema.parse(body);

    // Branch isolation (including missing branch assignment) is enforced by inventoryService.

    const result = await inventoryService.adjustStock(validatedData, ctx);

    return successResponse(result, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
