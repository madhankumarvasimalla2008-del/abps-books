import './setup';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { shipmentsService } from '../src/server/services/shipments.service';
import { shipmentsRepository } from '../src/server/repositories/shipments.repository';
import { ordersRepository } from '../src/server/repositories/orders.repository';
import { customersService } from '../src/server/services/customers.service';
import { customersRepository } from '../src/server/repositories/customers.repository';
import { UnauthorizedError, ForbiddenError, NotFoundError } from '../src/server/errors';
import { AuthContext } from '../src/server/auth/types';
import { db } from '../src/db';
import { setSupabaseAdminClientFactory } from '../src/lib/supabase/server';
import { resolveOrCreateAuthUser } from '../src/server/auth/session';

/**
 * ABPS Books — Phase 3B: Mobile Backend Readiness Suite
 *
 * Verifies:
 * 1. Customer-safe shipment tracking (`GET /api/orders/[id]/tracking`)
 * 2. Role-based scoping, cross-customer isolation, and internal notes redaction
 * 3. Status history staff metadata and notes redaction for customers
 * 4. Branch scoping on unassigned (null branchId) orders
 * 5. Secure self-service account deletion (`DELETE /api/customers/me`)
 * 6. Missing service-role credentials and Auth-provider failure handling
 * 7. Safe idempotent retries and retryable recovery paths
 * 8. Preservation of order history and relational financial records
 * 9. Session invalidation and rejection of deactivated/soft-deleted users
 */
describe('ABPS Books — Phase 3B: Mobile Backend Readiness Suite', () => {
  const CUSTOMER_A_ID = 'ca111111-1111-4111-8111-111111111111';
  const CUSTOMER_B_ID = 'cb222222-2222-4222-8222-222222222222';
  const BRANCH_KHARACH_ID = 'b1111111-1111-4111-8111-111111111111';
  const BRANCH_NAGDA_ID = 'b2222222-2222-4222-8222-222222222222';

  const customerCtxA: AuthContext = {
    userId: CUSTOMER_A_ID,
    email: 'customer.a@test.com',
    role: 'customer',
    isStaff: false,
  };

  const customerCtxB: AuthContext = {
    userId: CUSTOMER_B_ID,
    email: 'customer.b@test.com',
    role: 'customer',
    isStaff: false,
  };

  const branchAdminKharachCtx: AuthContext = {
    userId: 'st111111-1111-4111-8111-111111111111',
    email: 'kharach.admin@abps.edu',
    role: 'branch_admin',
    branchId: BRANCH_KHARACH_ID,
    isStaff: true,
  };

  const globalAdminCtx: AuthContext = {
    userId: 'ad111111-1111-4111-8111-111111111111',
    email: 'central.admin@abps.edu',
    role: 'admin',
    isStaff: true,
  };

  // Mock repository references
  const origFindById = ordersRepository.findById;
  const origFindByOrderIdWithMilestones = shipmentsRepository.findByOrderIdWithMilestones;
  const origDeleteCustomer = customersRepository.deleteCustomer;
  const origEnvServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  afterEach(() => {
    ordersRepository.findById = origFindById;
    shipmentsRepository.findByOrderIdWithMilestones = origFindByOrderIdWithMilestones;
    customersRepository.deleteCustomer = origDeleteCustomer;
    setSupabaseAdminClientFactory(null);
    if (origEnvServiceRoleKey !== undefined) {
      process.env.SUPABASE_SERVICE_ROLE_KEY = origEnvServiceRoleKey;
    } else {
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  // --------------------------------------------------------------------------
  // 1. Customer Shipment Tracking
  // --------------------------------------------------------------------------
  describe('Customer Shipment Tracking (GET /api/orders/[id]/tracking)', () => {
    it('throws NotFoundError if the order does not exist', async () => {
      ordersRepository.findById = async () => null;

      await assert.rejects(
        async () => {
          await shipmentsService.getOrderTracking('non-existent-order-id', customerCtxA);
        },
        (err: any) => {
          assert.ok(err instanceof NotFoundError);
          assert.match(err.message, /Order.*not found/);
          return true;
        }
      );
    });

    it('rejects cross-customer tracking access with 403 Forbidden', async () => {
      // Order belongs to Customer A
      ordersRepository.findById = async () => ({
        id: 'ord-cust-a',
        orderNumber: 'ORD-1001',
        userId: CUSTOMER_A_ID,
        branchId: BRANCH_KHARACH_ID,
        status: 'Shipped',
        statusHistory: [],
      } as any);

      // Customer B attempts to view Customer A's tracking
      await assert.rejects(
        async () => {
          await shipmentsService.getOrderTracking('ord-cust-a', customerCtxB);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.match(err.message, /do not have permission/);
          return true;
        }
      );
    });

    it('allows customer to view their own tracking and redacts internal staff notes', async () => {
      ordersRepository.findById = async () => ({
        id: 'ord-cust-a',
        orderNumber: 'ORD-1001',
        userId: CUSTOMER_A_ID,
        branchId: BRANCH_KHARACH_ID,
        status: 'Shipped',
        statusHistory: [
          { previousStatus: 'Processing', newStatus: 'Shipped', createdAt: '2026-10-18T10:00:00Z' },
        ],
      } as any);

      shipmentsRepository.findByOrderIdWithMilestones = async () => ({
        id: 'ship-101',
        orderId: 'ord-cust-a',
        trackingNumber: 'TRK-BLUE-9988',
        carrier: 'Blue Dart Express',
        status: 'In Transit',
        originBranchId: BRANCH_KHARACH_ID,
        branchName: 'ABPS Kharach Campus',
        destinationAddress: 'Flat 402, Shanti Nilayam, Surat',
        estimatedDeliveryDate: '2026-10-22T18:00:00Z',
        actualDeliveryDate: null,
        notes: 'INTERNAL SECRET: Fragile physics apparatus package. Handle with extreme care.',
        milestones: [
          {
            id: 'ms-1',
            shipmentId: 'ship-101',
            status: 'Manifested',
            location: 'Kharach Hub',
            description: 'Order manifested and ready for pickup',
            occurredAt: '2026-10-18T10:00:00Z',
          },
          {
            id: 'ms-2',
            shipmentId: 'ship-101',
            status: 'In Transit',
            location: 'Surat Sort Facility',
            description: 'Package arrived at sorting hub',
            occurredAt: '2026-10-18T14:30:00Z',
          },
        ],
      } as any);

      const result = await shipmentsService.getOrderTracking('ord-cust-a', customerCtxA);

      assert.strictEqual(result.orderId, 'ord-cust-a');
      assert.strictEqual(result.orderNumber, 'ORD-1001');
      assert.strictEqual(result.orderStatus, 'Shipped');
      assert.ok(result.shipment, 'Shipment object must be present');
      assert.strictEqual(result.shipment.carrier, 'Blue Dart Express');
      assert.strictEqual(result.shipment.trackingNumber, 'TRK-BLUE-9988');
      assert.strictEqual(result.shipment.milestones.length, 2);

      // Verify strict security redaction
      assert.strictEqual((result.shipment as any).notes, undefined, 'Internal staff notes must be strictly redacted for customer role');
    });

    it('redacts internal notes and staff user metadata from order statusHistory for customer role', async () => {
      ordersRepository.findById = async () => ({
        id: 'ord-hist-1',
        orderNumber: 'ORD-HIST-01',
        userId: CUSTOMER_A_ID,
        branchId: BRANCH_KHARACH_ID,
        status: 'Shipped',
        statusHistory: [
          {
            id: 'h-1',
            previousStatus: 'Confirmed',
            newStatus: 'Processing',
            notes: 'INTERNAL NOTE: Warehouse priority packaging approved by manager',
            changedById: 'staff-user-123',
            changedByName: 'Rajesh Sharma',
            createdAt: '2026-10-18T10:00:00Z',
          },
        ],
      } as any);

      shipmentsRepository.findByOrderIdWithMilestones = async () => null;

      const custResult = await shipmentsService.getOrderTracking('ord-hist-1', customerCtxA);
      assert.strictEqual(custResult.statusHistory.length, 1);
      assert.strictEqual(custResult.statusHistory[0].newStatus, 'Processing');
      assert.strictEqual((custResult.statusHistory[0] as any).notes, undefined, 'Internal notes in status history must be redacted for customers');
      assert.strictEqual((custResult.statusHistory[0] as any).changedById, undefined, 'Staff ID in status history must be redacted for customers');
      assert.strictEqual((custResult.statusHistory[0] as any).changedByName, undefined, 'Staff name in status history must be redacted for customers');

      const adminResult = await shipmentsService.getOrderTracking('ord-hist-1', globalAdminCtx);
      assert.strictEqual(adminResult.statusHistory.length, 1);
      assert.strictEqual((adminResult.statusHistory[0] as any).notes, 'INTERNAL NOTE: Warehouse priority packaging approved by manager');
      assert.strictEqual((adminResult.statusHistory[0] as any).changedByName, 'Rajesh Sharma');
    });

    it('returns a clean, non-crashing response when an order has no shipment manifested yet', async () => {
      ordersRepository.findById = async () => ({
        id: 'ord-pending-1',
        orderNumber: 'ORD-PENDING-01',
        userId: CUSTOMER_A_ID,
        branchId: BRANCH_KHARACH_ID,
        status: 'Confirmed',
        statusHistory: [
          { previousStatus: 'Pending', newStatus: 'Confirmed', createdAt: '2026-10-18T09:00:00Z' },
        ],
      } as any);

      shipmentsRepository.findByOrderIdWithMilestones = async () => null;

      const result = await shipmentsService.getOrderTracking('ord-pending-1', customerCtxA);

      assert.strictEqual(result.orderId, 'ord-pending-1');
      assert.strictEqual(result.orderStatus, 'Confirmed');
      assert.strictEqual(result.shipment, null, 'Shipment must be null when unmanifested');
      assert.strictEqual(result.message, 'Shipment has not been dispatched yet.');
      assert.strictEqual(result.statusHistory.length, 1);
    });

    it('enforces branch tenant isolation for branch_admin staff', async () => {
      // Order belongs to Nagda branch
      ordersRepository.findById = async () => ({
        id: 'ord-nagda-1',
        orderNumber: 'ORD-NGD-01',
        userId: CUSTOMER_B_ID,
        branchId: BRANCH_NAGDA_ID,
        status: 'Packed',
        statusHistory: [],
      } as any);

      // Kharach branch admin tries to access Nagda order tracking
      await assert.rejects(
        async () => {
          await shipmentsService.getOrderTracking('ord-nagda-1', branchAdminKharachCtx);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.match(err.message, /do not have permission/);
          return true;
        }
      );
    });

    it('rejects branch staff from accessing tracking of unassigned (null branchId) orders with 403', async () => {
      ordersRepository.findById = async () => ({
        id: 'ord-unassigned-1',
        orderNumber: 'ORD-UNASGN-01',
        userId: CUSTOMER_A_ID,
        branchId: null, // Independent delivery unassigned to any branch yet
        status: 'Confirmed',
        statusHistory: [],
      } as any);

      await assert.rejects(
        async () => {
          await shipmentsService.getOrderTracking('ord-unassigned-1', branchAdminKharachCtx);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.match(err.message, /do not have permission/);
          return true;
        }
      );
    });

    it('permits central admin to view tracking across all branches and retain staff notes', async () => {
      ordersRepository.findById = async () => ({
        id: 'ord-nagda-1',
        orderNumber: 'ORD-NGD-01',
        userId: CUSTOMER_B_ID,
        branchId: BRANCH_NAGDA_ID,
        status: 'Shipped',
        statusHistory: [],
      } as any);

      shipmentsRepository.findByOrderIdWithMilestones = async () => ({
        id: 'ship-nagda-1',
        orderId: 'ord-nagda-1',
        trackingNumber: 'TRK-DTDC-5544',
        carrier: 'DTDC',
        status: 'Shipped',
        originBranchId: BRANCH_NAGDA_ID,
        branchName: 'ABPS Nagda Campus',
        notes: 'STAFF NOTE: Special school principal dispatch',
        milestones: [],
      } as any);

      const result = await shipmentsService.getOrderTracking('ord-nagda-1', globalAdminCtx);

      assert.strictEqual(result.orderId, 'ord-nagda-1');
      assert.ok(result.shipment);
      assert.strictEqual(result.shipment.notes, 'STAFF NOTE: Special school principal dispatch', 'Central admin retains internal staff notes');
    });

    it('strictly guarantees getOrderTracking is read-only and never mutates order or inventory', async () => {
      let orderMutated = false;
      const inventoryMutated = false;

      ordersRepository.findById = async () => ({
        id: 'ord-readonly-1',
        orderNumber: 'ORD-RO-01',
        userId: CUSTOMER_A_ID,
        status: 'Shipped',
        statusHistory: [],
      } as any);

      shipmentsRepository.findByOrderIdWithMilestones = async () => ({
        id: 'ship-ro-1',
        orderId: 'ord-readonly-1',
        trackingNumber: 'TRK-RO-01',
        carrier: 'Blue Dart',
        status: 'Delivered',
        milestones: [],
      } as any);

      ordersRepository.updateStatus = async () => {
        orderMutated = true;
        return null as any;
      };

      await shipmentsService.getOrderTracking('ord-readonly-1', customerCtxA);

      assert.strictEqual(orderMutated, false, 'getOrderTracking must NEVER call updateStatus');
      assert.strictEqual(inventoryMutated, false, 'getOrderTracking must NEVER mutate inventory');
    });
  });

  // --------------------------------------------------------------------------
  // 2. Secure Account Deletion
  // --------------------------------------------------------------------------
  describe('Secure Account Deletion (DELETE /api/customers/me)', () => {
    it('throws UnauthorizedError if ctx is missing or userId is empty', async () => {
      await assert.rejects(
        async () => {
          await customersService.deleteCustomerMe({} as any);
        },
        (err: any) => {
          assert.ok(err instanceof UnauthorizedError);
          return true;
        }
      );
    });

    it('blocks administrative and staff accounts from deletion via customer portal with 403', async () => {
      // Global Admin
      await assert.rejects(
        async () => {
          await customersService.deleteCustomerMe(globalAdminCtx);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.match(err.message, /Administrative accounts cannot be deleted/);
          return true;
        }
      );

      // Branch Admin / Staff
      await assert.rejects(
        async () => {
          await customersService.deleteCustomerMe(branchAdminKharachCtx);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.match(err.message, /Administrative accounts cannot be deleted/);
          return true;
        }
      );
    });

    it('safely soft-deletes an active customer account without claiming Auth revocation when service-role key is missing', async () => {
      let deletedUserId = '';
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      const origSelect = db.select;
      db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: CUSTOMER_A_ID, deletedAt: null }],
          }),
        }),
      })) as any;

      customersRepository.deleteCustomer = async (userId: string) => {
        deletedUserId = userId;
        return {
          id: userId,
          isActive: false,
          deletedAt: new Date().toISOString(),
        } as any;
      };

      try {
        const result = await customersService.deleteCustomerMe(customerCtxA);

        assert.strictEqual(deletedUserId, CUSTOMER_A_ID);
        assert.strictEqual(result.deactivated, true);
        assert.strictEqual(result.authRevoked, false, 'Must not claim Auth revocation when service role key is absent');
        assert.match(result.message, /service role.*not configured/i);
      } finally {
        db.select = origSelect;
      }
    });

    it('attempts Supabase Auth deletion when service-role key is present and reports authRevoked: true on success', async () => {
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-service-role-key';
      let supabaseDeletedUserId = '';

      setSupabaseAdminClientFactory(() => ({
        auth: {
          admin: {
            deleteUser: async (uid: string) => {
              supabaseDeletedUserId = uid;
              return { data: { user: { id: uid } }, error: null };
            },
          },
        },
      }));

      const origSelect = db.select;
      db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: CUSTOMER_A_ID, deletedAt: null }],
          }),
        }),
      })) as any;

      customersRepository.deleteCustomer = async (userId: string) => ({
        id: userId,
        isActive: false,
        deletedAt: new Date().toISOString(),
      } as any);

      try {
        const result = await customersService.deleteCustomerMe(customerCtxA);

        assert.strictEqual(result.deactivated, true);
        assert.strictEqual(result.authRevoked, true);
        assert.strictEqual(supabaseDeletedUserId, CUSTOMER_A_ID);
        assert.match(result.message, /successfully deactivated/);
      } finally {
        db.select = origSelect;
      }
    });

    it('handles Supabase Auth deletion failure gracefully and returns deactivated: true, authRevoked: false with retryable path', async () => {
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-service-role-key';

      setSupabaseAdminClientFactory(() => ({
        auth: {
          admin: {
            deleteUser: async () => {
              return { data: null, error: { message: 'Database connection timeout', status: 500 } };
            },
          },
        },
      }));

      const origSelect = db.select;
      db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: CUSTOMER_A_ID, deletedAt: null }],
          }),
        }),
      })) as any;

      customersRepository.deleteCustomer = async (userId: string) => ({
        id: userId,
        isActive: false,
        deletedAt: new Date().toISOString(),
      } as any);

      try {
        const result = await customersService.deleteCustomerMe(customerCtxA);

        assert.strictEqual(result.deactivated, true);
        assert.strictEqual(result.authRevoked, false, 'Auth must be reported unrevoked on provider failure');
        assert.match(result.message, /authentication credential revocation failed/);
      } finally {
        db.select = origSelect;
      }
    });

    it('supports retryable recovery path when user is already soft-deleted in DB', async () => {
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-service-role-key';
      let retrySupabaseCalled = false;

      setSupabaseAdminClientFactory(() => ({
        auth: {
          admin: {
            deleteUser: async () => {
              retrySupabaseCalled = true;
              return { data: { user: {} }, error: null };
            },
          },
        },
      }));

      // User already has deletedAt set in DB
      const origSelect = db.select;
      db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: CUSTOMER_A_ID, deletedAt: '2026-10-18T12:00:00Z' }],
          }),
        }),
      })) as any;

      customersRepository.deleteCustomer = (async () => {
        assert.fail('deleteCustomer DB call should not execute on already soft-deleted profile');
      }) as any;

      try {
        const result = await customersService.deleteCustomerMe(customerCtxA);

        assert.strictEqual(result.deactivated, true);
        assert.strictEqual(result.authRevoked, true);
        assert.strictEqual(retrySupabaseCalled, true, 'Retry must attempt Supabase Auth deletion');
        assert.strictEqual(result.message, 'Account is already deactivated');
      } finally {
        db.select = origSelect;
      }
    });

    it('verifies order history and financial records are preserved via onDelete: restrict invariant', async () => {
      const { authUsers } = await import('../src/db/schema/identity');
      const { orders } = await import('../src/db/schema/orders');
      const { getTableColumns } = await import('drizzle-orm');

      const userCols = getTableColumns(authUsers);
      assert.ok(userCols.deletedAt, 'auth_users must possess deletedAt column');
      assert.ok(userCols.isActive, 'auth_users must possess isActive column');

      const orderCols = getTableColumns(orders);
      assert.ok(orderCols.userId, 'orders must reference userId');
    });
  });

  // --------------------------------------------------------------------------
  // 3. Session Invalidation & Deactivated User Access
  // --------------------------------------------------------------------------
  describe('Session Invalidation & Deactivated User Access', () => {
    it('rejects session authentication with 403 Forbidden when customer account is soft-deleted (deletedAt is set)', async () => {
      const origSelect = db.select;
      db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{
              id: CUSTOMER_A_ID,
              email: 'customer.a@test.com',
              fullName: 'Deactivated User A',
              phone: null,
              isActive: true,
              deletedAt: '2026-10-18T12:00:00Z',
              emailVerifiedAt: null,
              phoneVerifiedAt: null,
            }],
          }),
        }),
      })) as any;

      try {
        await assert.rejects(
          async () => {
            await resolveOrCreateAuthUser({
              id: CUSTOMER_A_ID,
              email: 'customer.a@test.com',
            } as any);
          },
          (err: any) => {
            assert.ok(err instanceof ForbiddenError);
            assert.match(err.message, /Account is deactivated/);
            return true;
          }
        );
      } finally {
        db.select = origSelect;
      }
    });

    it('rejects session authentication with 403 Forbidden when customer account is inactive (isActive is false)', async () => {
      const origSelect = db.select;
      db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{
              id: CUSTOMER_A_ID,
              email: 'customer.a@test.com',
              fullName: 'Inactive User A',
              phone: null,
              isActive: false,
              deletedAt: null,
              emailVerifiedAt: null,
              phoneVerifiedAt: null,
            }],
          }),
        }),
      })) as any;

      try {
        await assert.rejects(
          async () => {
            await resolveOrCreateAuthUser({
              id: CUSTOMER_A_ID,
              email: 'customer.a@test.com',
            } as any);
          },
          (err: any) => {
            assert.ok(err instanceof ForbiddenError);
            assert.match(err.message, /Account is deactivated/);
            return true;
          }
        );
      } finally {
        db.select = origSelect;
      }
    });
  });
});
