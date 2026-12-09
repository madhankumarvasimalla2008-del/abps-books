import './setup';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { ordersService } from '../src/server/services/orders.service';
import { ordersRepository, CreateOrderTxInput } from '../src/server/repositories/orders.repository';
import { productsRepository } from '../src/server/repositories/products.repository';
import { ForbiddenError } from '../src/server/errors';
import { AuthContext } from '../src/server/auth/types';
import { POST as createOrderRoute } from '../src/app/api/orders/route';
import { OrderFilterInput } from '../src/server/validation/orders';

/** Prompt 7 — customer data ownership gaps: order lists, forged userId on create, status changes. */

const ME = 'c1111111-1111-4111-8111-111111111111';
const OTHER = 'c2222222-2222-4222-8222-222222222222';
const PID = 'a1111111-1111-4111-8111-111111111111';
const customer: AuthContext = { userId: ME, email: 'me@test.local', role: 'customer', branchId: null, isStaff: false };

describe('Prompt 7: customer data ownership', () => {
  const orig = {
    findMany: ordersRepository.findMany,
    findById: ordersRepository.findById,
    createOrderTx: ordersRepository.createOrderTx,
    productFindById: productsRepository.findById,
  };
  afterEach(() => {
    ordersRepository.findMany = orig.findMany;
    ordersRepository.findById = orig.findById;
    ordersRepository.createOrderTx = orig.createOrderTx;
    productsRepository.findById = orig.productFindById;
  });

  it("a customer's order list is always scoped to their own userId, even when another is requested", async () => {
    let seen: OrderFilterInput | null = null;
    ordersRepository.findMany = (async (filters: OrderFilterInput) => {
      seen = filters;
      return { data: [], total: 0, page: 1, pageSize: 20, totalPages: 0 };
    }) as never;
    await ordersService.listOrders({ page: 1, pageSize: 20, userId: OTHER } as OrderFilterInput, customer);
    assert.equal((seen as unknown as OrderFilterInput).userId, ME);
  });

  it('POST /api/orders ignores a forged userId and creates the order for the signed-in customer', async () => {
    productsRepository.findById = (async () => ({
      id: PID,
      title: 'Mathematics Class 10',
      isbn: '978-81-7450-482-1',
      sku: 'MTH-10',
      publisher: 'NCERT',
      mrp: '160.00',
      sellingPrice: '152.00',
      bulkThreshold: 0,
      bulkDiscountPercent: '0',
      status: 'in_stock',
      isAbpsApproved: true,
      categoryIsActive: true,
    })) as never;
    let captured: CreateOrderTxInput | null = null;
    ordersRepository.createOrderTx = (async (input: CreateOrderTxInput) => {
      captured = input;
      return { id: 'o1', userId: input.userId };
    }) as never;

    const res = await createOrderRoute(
      new NextRequest('https://x.test/api/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-user-id': ME, 'x-user-role': 'customer', 'x-user-email': 'me@test.local' },
        body: JSON.stringify({
          userId: OTHER,
          items: [{ productId: PID, quantity: 1 }],
          paymentMethod: 'Manual Payment',
          shippingAddress: { recipientName: 'A', recipientPhone: '9876543210', addressLine1: 'X', city: 'C', state: 'S', pincode: '500001' },
        }),
      })
    );
    assert.equal(res.status, 201);
    assert.equal((captured as unknown as CreateOrderTxInput).userId, ME);
  });

  it('customers cannot change order status, even on their own orders', async () => {
    ordersRepository.findById = (async () => ({ id: 'o1', userId: ME, status: 'Pending', branchId: null })) as never;
    await assert.rejects(ordersService.updateOrderStatus('o1', { status: 'Cancelled' }, customer), ForbiddenError);
  });
});
