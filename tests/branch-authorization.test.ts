import './setup';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { ForbiddenError } from '../src/server/errors';
import { AuthContext } from '../src/server/auth/types';
import { assertBranchAccess, resolveBranchScope } from '../src/server/auth/guard';
import { purchaseOrdersService } from '../src/server/services/purchase-orders.service';
import { purchaseOrdersRepository } from '../src/server/repositories/purchase-orders.repository';
import { shipmentsService } from '../src/server/services/shipments.service';
import { shipmentsRepository } from '../src/server/repositories/shipments.repository';
import { ordersService } from '../src/server/services/orders.service';
import { ordersRepository } from '../src/server/repositories/orders.repository';
import { customersService } from '../src/server/services/customers.service';
import { customersRepository } from '../src/server/repositories/customers.repository';
import { notificationsService } from '../src/server/services/notifications.service';
import { notificationsRepository } from '../src/server/repositories/notifications.repository';
import { auditService } from '../src/server/services/audit.service';
import { auditRepository } from '../src/server/repositories/audit.repository';
import { inventoryService } from '../src/server/services/inventory.service';
import { dashboardRepository } from '../src/server/repositories/dashboard.repository';
import { POST as createCustomerRoute } from '../src/app/api/customers/route';
import { POST as createAuditLogRoute } from '../src/app/api/audit-logs/route';

/**
 * Prompt 2 — branch & ownership authorization regression suite.
 * Repositories are stubbed; no database access.
 */
describe('Branch & ownership authorization (regression)', () => {
  const BRANCH_A = 'ba000000-0000-4000-8000-000000000001';
  const BRANCH_B = 'bb000000-0000-4000-8000-000000000002';
  const CUSTOMER_1 = 'c1000000-0000-4000-8000-000000000001';
  const CUSTOMER_2 = 'c2000000-0000-4000-8000-000000000002';

  const ctx = (role: AuthContext['role'], branchId: string | null = BRANCH_A, userId = `${role}-user`): AuthContext => ({
    userId,
    email: `${role}@test.local`,
    role,
    branchId,
    isStaff: role !== 'customer',
  });

  const admin = ctx('admin', null);
  const branchAdminA = ctx('branch_admin');
  const warehouseA = ctx('warehouse');
  const salesA = ctx('sales');
  const customer1 = ctx('customer', null, CUSTOMER_1);

  const originals: Array<[any, string, any]> = [];
  const stub = (obj: any, key: string, fn: any) => {
    originals.push([obj, key, obj[key]]);
    obj[key] = fn;
  };
  afterEach(() => {
    while (originals.length) {
      const [obj, key, fn] = originals.pop()!;
      obj[key] = fn;
    }
  });

  const forbidden = (err: any) => {
    assert.ok(err instanceof ForbiddenError, `expected ForbiddenError, got ${err?.name}: ${err?.message}`);
    return true;
  };
  const emptyPage = async () => ({ data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } });

  describe('central guard helpers', () => {
    it('admin is global; scoped roles resolve to their own branch', () => {
      assert.equal(resolveBranchScope(admin, BRANCH_B), null);
      for (const c of [branchAdminA, warehouseA, salesA]) {
        assert.equal(resolveBranchScope(c), BRANCH_A);
        assert.equal(resolveBranchScope(c, BRANCH_A), BRANCH_A);
      }
    });

    it('scoped staff cannot request another branch', () => {
      for (const c of [branchAdminA, warehouseA, salesA]) {
        assert.throws(() => resolveBranchScope(c, BRANCH_B), forbidden);
      }
    });

    it('scoped staff with no branch assignment are denied (never widened to global)', () => {
      for (const role of ['branch_admin', 'warehouse', 'sales'] as const) {
        assert.throws(() => resolveBranchScope(ctx(role, null)), forbidden);
      }
    });

    it('customers have no staff branch scope', () => {
      assert.throws(() => resolveBranchScope(customer1), forbidden);
    });

    it('scoped staff are denied unassigned (null-branch) resources; admin is not', () => {
      assert.throws(() => assertBranchAccess(branchAdminA, null), forbidden);
      assert.doesNotThrow(() => assertBranchAccess(admin, null));
      assert.doesNotThrow(() => assertBranchAccess(branchAdminA, BRANCH_A));
    });
  });

  describe('missing branch assignment on list endpoints', () => {
    const unassigned = [ctx('branch_admin', null), ctx('warehouse', null), ctx('sales', null)];

    beforeEach(() => {
      stub(purchaseOrdersRepository, 'findMany', emptyPage);
      stub(shipmentsRepository, 'findMany', emptyPage);
      stub(ordersRepository, 'findMany', emptyPage);
      stub(auditRepository, 'findMany', emptyPage);
      stub(customersRepository, 'findMany', emptyPage);
    });

    it('purchase orders, shipments, orders, audit logs and customers all reject', async () => {
      for (const c of unassigned) {
        await assert.rejects(purchaseOrdersService.listPurchaseOrders({ page: 1, pageSize: 20 } as any, c), forbidden);
        await assert.rejects(shipmentsService.listShipments({ page: 1, pageSize: 20 } as any, c), forbidden);
        await assert.rejects(ordersService.listOrders({ page: 1, pageSize: 20 } as any, c), forbidden);
        await assert.rejects(auditService.listLogs({ page: 1, pageSize: 20 } as any, c), forbidden);
        await assert.rejects(customersService.listCustomers({ page: 1, pageSize: 20 } as any, c), forbidden);
      }
    });

    it('dashboard rejects instead of falling back to global data', async () => {
      await assert.rejects(dashboardRepository.getDashboardData(ctx('branch_admin', null)), forbidden);
    });
  });

  describe('list scoping forces the caller branch', () => {
    it('sales staff list is forced to their own branch', async () => {
      let captured: any;
      stub(ordersRepository, 'findMany', async (f: any) => {
        captured = f;
        return emptyPage();
      });
      await ordersService.listOrders({ page: 1, pageSize: 20 } as any, salesA);
      assert.equal(captured.branchId, BRANCH_A);
    });

    it('admin may filter any branch', async () => {
      let captured: any;
      stub(purchaseOrdersRepository, 'findMany', async (f: any) => {
        captured = f;
        return emptyPage();
      });
      await purchaseOrdersService.listPurchaseOrders({ branchId: BRANCH_B, page: 1, pageSize: 20 } as any, admin);
      assert.equal(captured.branchId, BRANCH_B);
    });
  });

  describe('cross-branch resource access', () => {
    it('purchase order from another branch: view denied, create for another branch denied', async () => {
      stub(purchaseOrdersRepository, 'findById', async (id: string) => ({ id, targetBranchId: BRANCH_B }));
      await assert.rejects(purchaseOrdersService.getPurchaseOrderById('po-1', branchAdminA), forbidden);
      await assert.rejects(
        purchaseOrdersService.createPurchaseOrder({ targetBranchId: BRANCH_B, items: [] } as any, warehouseA),
        forbidden
      );
      // admin positive case
      const po = await purchaseOrdersService.getPurchaseOrderById('po-1', admin);
      assert.equal(po.targetBranchId, BRANCH_B);
    });

    it('shipment create: spoofed originBranchId from another branch is denied', async () => {
      stub(ordersRepository, 'findById', async (id: string) => ({ id, branchId: BRANCH_A, status: 'Packed' }));
      await assert.rejects(
        shipmentsService.createShipment({ orderId: 'ord-1', originBranchId: BRANCH_B } as any, warehouseA),
        forbidden
      );
    });

    it('order from another branch: sales staff denied, own-branch allowed', async () => {
      stub(ordersRepository, 'findById', async (id: string) => ({
        id,
        branchId: id === 'own' ? BRANCH_A : BRANCH_B,
        userId: CUSTOMER_1,
      }));
      await assert.rejects(ordersService.getOrderById('other', salesA), forbidden);
      const order = await ordersService.getOrderById('own', salesA);
      assert.equal(order.branchId, BRANCH_A);
    });

    it('inventory adjustment for another branch is denied', async () => {
      await assert.rejects(
        inventoryService.adjustStock(
          { branchId: BRANCH_B, productId: 'p', quantityDelta: 1, movementType: 'Stock Adjustment', referenceType: 'MANUAL' } as any,
          warehouseA
        ),
        forbidden
      );
    });

    it('audit log of another branch or with no branch is denied to branch staff', async () => {
      stub(auditRepository, 'findById', async (id: string) => ({ id, branchId: id === 'none' ? null : BRANCH_B }));
      await assert.rejects(auditService.getLogById('other', branchAdminA), forbidden);
      await assert.rejects(auditService.getLogById('none', branchAdminA), forbidden);
    });

    it('customers cannot update order status (role escalation)', async () => {
      stub(ordersRepository, 'findById', async (id: string) => ({ id, branchId: BRANCH_A, userId: CUSTOMER_1 }));
      await assert.rejects(
        ordersService.updateOrderStatus('ord-1', { status: 'Delivered' } as any, customer1),
        forbidden
      );
    });
  });

  describe('customer records', () => {
    beforeEach(() => {
      stub(customersRepository, 'findById', async (id: string) => ({
        id,
        defaultBranchId: id === CUSTOMER_1 ? BRANCH_A : BRANCH_B,
      }));
      stub(customersRepository, 'listAddresses', async () => []);
    });

    it("a customer cannot read another customer's profile or addresses", async () => {
      await assert.rejects(customersService.getCustomerById(CUSTOMER_2, customer1), forbidden);
      await assert.rejects(customersService.listAddresses(CUSTOMER_2, customer1), forbidden);
      await assert.rejects(customersService.createAddress(CUSTOMER_2, {} as any, customer1), forbidden);
      assert.deepEqual(await customersService.listAddresses(CUSTOMER_1, customer1), []);
    });

    it('a customer cannot change their own account status', async () => {
      await assert.rejects(customersService.updateCustomer(CUSTOMER_1, { status: 'active' } as any, customer1), forbidden);
    });

    it('warehouse staff have no access to customer records', async () => {
      await assert.rejects(customersService.getCustomerById(CUSTOMER_1, warehouseA), forbidden);
      await assert.rejects(customersService.createCustomer({ email: 'x@y.z' } as any, warehouseA), forbidden);
    });

    it('branch staff only see customers of their own branch', async () => {
      await assert.rejects(customersService.getCustomerById(CUSTOMER_2, branchAdminA), forbidden);
      const own = await customersService.getCustomerById(CUSTOMER_1, salesA);
      assert.equal(own.id, CUSTOMER_1);
    });
  });

  describe('notifications ownership', () => {
    it('non-admin staff list is narrowed to their own notifications', async () => {
      let captured: any;
      stub(notificationsRepository, 'findMany', async (f: any) => {
        captured = f;
        return emptyPage();
      });
      await notificationsService.listNotifications({ userId: 'someone-else', page: 1, pageSize: 20 } as any, branchAdminA);
      assert.equal(captured.userId, branchAdminA.userId);
    });

    it("non-admin staff cannot read another user's notification", async () => {
      stub(notificationsRepository, 'findById', async (id: string) => ({ id, userId: 'someone-else' }));
      await assert.rejects(notificationsService.getNotificationById('n-1', warehouseA), forbidden);
      const n = await notificationsService.getNotificationById('n-1', admin);
      assert.equal(n.userId, 'someone-else');
    });
  });

  describe('route-level authentication', () => {
    const originalEnv = process.env.NODE_ENV;
    afterEach(() => {
      (process.env as Record<string, string | undefined>).NODE_ENV = originalEnv;
    });

    const post = (url: string, headers: Record<string, string> = {}) =>
      new NextRequest(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ email: 'new@test.local', action: 'X', entityType: 'Y' }),
      });

    it('unauthenticated POST /api/customers and POST /api/audit-logs return 401', async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      assert.equal((await createCustomerRoute(post('https://x.test/api/customers'))).status, 401);
      assert.equal((await createAuditLogRoute(post('https://x.test/api/audit-logs'))).status, 401);
    });

    it('spoofed admin identity headers are ignored in production', async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      const spoof = { 'x-user-id': 'attacker', 'x-user-role': 'admin', 'x-user-email': 'a@evil.test' };
      assert.equal((await createCustomerRoute(post('https://x.test/api/customers', spoof))).status, 401);
      assert.equal((await createAuditLogRoute(post('https://x.test/api/audit-logs', spoof))).status, 401);
    });
  });
});
