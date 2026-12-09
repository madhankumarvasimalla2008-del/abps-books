import { NextRequest } from 'next/server';
import { customersService } from '@/server/services/customers.service';
import { extractAuthContext, requireAuth } from '@/server/auth/guard';
import { handleApiError, successResponse } from '@/server/utils/api-response';

export async function GET(req: NextRequest) {
  try {
    const ctx = requireAuth(await extractAuthContext(req));
    const customer = await customersService.getCustomerById(ctx.userId, ctx);

    return successResponse(customer);
  } catch (error) {
    return handleApiError(error);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = requireAuth(await extractAuthContext(req));
    const result = await customersService.deleteCustomerMe(ctx);

    return successResponse(result);
  } catch (error) {
    return handleApiError(error);
  }
}
