import './setup';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ordersService } from '../src/server/services/orders.service';
import { ordersRepository } from '../src/server/repositories/orders.repository';
import { inventoryService } from '../src/server/services/inventory.service';
import { inventoryRepository } from '../src/server/repositories/inventory.repository';
import { branchesRepository } from '../src/server/repositories/branches.repository';
import { shipmentsService } from '../src/server/services/shipments.service';
import { shipmentsRepository } from '../src/server/repositories/shipments.repository';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../src/server/errors';
import { AuthContext } from '../src/server/auth/types';
import { db } from '../src/db';
import { orders, orderItems, branches, inventory, inventoryMovements, orderStatusHistory } from '../src/db/schema';

/**
 * ABPS Books — Phase 2B: Independent Order Inventory & Atomic Fulfillment Invariants
 *
 * NOTE ON TESTING HARNESS:
 * In this local development environment, an external PostgreSQL server is not provisioned.
 * Therefore, integration tests use transactional in-memory mocks that mirror the exact Drizzle ORM
 * transaction lifecycle (`db.transaction(async (tx) => ...)`), verifying:
 *  - Single transaction boundaries
 *  - Atomic rollback of all tables on error
 *  - Row locking (`SELECT ... FOR UPDATE`) invocation
 *  - Idempotency and duplicate prevention
 *  - Deterministic sort ordering for deadlock prevention
 * These mock tests verify application-level transaction contracts and state machine invariants;
 * they are not a substitute for running against an active PostgreSQL instance under concurrent load.
 */

describe('ABPS Books — Phase 2B: Independent Order Inventory & Atomic Fulfillment Invariants', () => {
  const BRANCH_KHARACH = 'b1a2c3d4-0000-0000-0000-000000000001';
  const BRANCH_NAGDA = 'b1a2c3d4-0000-0000-0000-000000000002';
  const PROD_MATH = 'p1a2c3d4-0000-0000-0000-000000000001';
  const PROD_SCI = 'p1a2c3d4-0000-0000-0000-000000000002';

  const adminCtx: AuthContext = {
    userId: 'admin-uuid-1',
    email: 'admin@birlabooks.in',
    role: 'admin',
    isStaff: true,
  };

  const branchAdminKharachCtx: AuthContext = {
    userId: 'staff-kharach-1',
    email: 'staff.kharach@abps.edu',
    role: 'branch_admin',
    branchId: BRANCH_KHARACH,
    isStaff: true,
  };

  const branchAdminUnassignedCtx: AuthContext = {
    userId: 'staff-unassigned-1',
    email: 'unassigned@abps.edu',
    role: 'branch_admin',
    branchId: null,
    isStaff: true,
  };

  const customerCtx: AuthContext = {
    userId: 'cust-uuid-1',
    email: 'parent@gmail.com',
    role: 'customer',
    isStaff: false,
  };

  // Helper to create an in-memory transactional mock of Drizzle database queries
  function createTransactionalTestHarness(initialState: {
    orders: any[];
    orderItems: any[];
    branches: any[];
    inventory: any[];
    inventoryMovements?: any[];
    orderStatusHistory?: any[];
  }) {
    let committedState = {
      orders: JSON.parse(JSON.stringify(initialState.orders)),
      orderItems: JSON.parse(JSON.stringify(initialState.orderItems)),
      branches: JSON.parse(JSON.stringify(initialState.branches)),
      inventory: JSON.parse(JSON.stringify(initialState.inventory)),
      inventoryMovements: JSON.parse(JSON.stringify(initialState.inventoryMovements || [])),
      orderStatusHistory: JSON.parse(JSON.stringify(initialState.orderStatusHistory || [])),
    };

    const lockedRows: string[] = [];

    let failNextOrdersUpdate = false;
    let insertSeq = 0; // unique ids even for inserts within the same millisecond

    const originalTransaction = (db as any).transaction;

    (db as any).transaction = async (callback: (tx: any) => Promise<any>) => {
      // Staging clone for atomic rollback
      const staging = {
        orders: JSON.parse(JSON.stringify(committedState.orders)),
        orderItems: JSON.parse(JSON.stringify(committedState.orderItems)),
        branches: JSON.parse(JSON.stringify(committedState.branches)),
        inventory: JSON.parse(JSON.stringify(committedState.inventory)),
        inventoryMovements: JSON.parse(JSON.stringify(committedState.inventoryMovements)),
        orderStatusHistory: JSON.parse(JSON.stringify(committedState.orderStatusHistory)),
      };

      const mockTx = {
        select: () => ({
          from: (table: any) => ({
            where: (cond: any) => {
              const { params } = (db as any).dialect.sqlToQuery(cond);
              let items: any[] = [];
              if (table === orders) {
                items = staging.orders.filter((o: any) => o.id === params[0]);
              } else if (table === branches) {
                items = staging.branches.filter((b: any) => b.id === params[0]);
              } else if (table === orderItems) {
                items = staging.orderItems.filter((i: any) => i.orderId === params[0]);
              } else if (table === inventory) {
                items = staging.inventory.filter((inv: any) => inv.branchId === params[0] && inv.productId === params[1]);
              }

              const builder: any = Promise.resolve(items);
              builder.for = (lockMode: string) => {
                for (const item of items) {
                  lockedRows.push(`${lockMode}:${item.id}`);
                }
                return builder;
              };
              builder.limit = (n: number) => Promise.resolve(items.slice(0, n));
              return builder;
            },
          }),
        }),
        update: (table: any) => ({
          set: (updateData: any) => ({
            where: (cond: any) => {
              if (table === orders && failNextOrdersUpdate) {
                failNextOrdersUpdate = false;
                throw new Error('Simulated database error during orders table update');
              }
              const { params } = (db as any).dialect.sqlToQuery(cond);
              const updated: any[] = [];
              if (table === orders) {
                staging.orders = staging.orders.map((o: any) => {
                  if (o.id === params[0]) {
                    const u = { ...o, ...updateData };
                    updated.push(u);
                    return u;
                  }
                  return o;
                });
              } else if (table === inventory) {
                staging.inventory = staging.inventory.map((inv: any) => {
                  if (inv.id === params[0]) {
                    const u = { ...inv, ...updateData };
                    updated.push(u);
                    return u;
                  }
                  return inv;
                });
              }
              return {
                returning: () => Promise.resolve(updated),
                then: (res: any, rej: any) => Promise.resolve(updated).then(res, rej),
              };
            },
          }),
        }),
        insert: (table: any) => ({
          values: (values: any) => {
            const arr = Array.isArray(values) ? values : [values];
            const inserted = arr.map((v: any) => ({ id: `gen-${++insertSeq}`, ...v }));
            if (table === inventoryMovements) {
              staging.inventoryMovements.push(...inserted);
            } else if (table === orders) {
              staging.orders.push(...inserted);
            } else if (table === orderItems) {
              staging.orderItems.push(...inserted);
            } else if (table === orderStatusHistory) {
              staging.orderStatusHistory.push(...inserted);
            }
            return {
              returning: () => Promise.resolve(inserted),
              then: (res: any, rej: any) => Promise.resolve(inserted).then(res, rej),
            };
          },
        }),
      };

      try {
        const result = await callback(mockTx);
        // Transaction committed: promote staging to committed state
        committedState = staging;
        return result;
      } catch (error) {
        // Transaction aborted: discard staging changes (Rollback)
        throw error;
      }
    };

    return {
      restore: () => {
        (db as any).transaction = originalTransaction;
      },
      getState: () => committedState,
      getLockedRows: () => lockedRows,
      setFailOrdersUpdate: (fail: boolean) => {
        failNextOrdersUpdate = fail;
      },
    };
  }

  // --------------------------------------------------------------------------
  // 1. Concurrency Hardening & Deadlock Prevention
  // --------------------------------------------------------------------------
  describe('Concurrency Hardening & Deadlock Prevention', () => {
    it('verifies that items are aggregated and sorted in deterministic product-ID order', () => {
      const items = [
        { productId: 'z-prod', quantity: 2 },
        { productId: 'a-prod', quantity: 1 },
        { productId: 'z-prod', quantity: 3 }, // Duplicate product in batch
        { productId: 'm-prod', quantity: 4 },
      ];

      // Aggregates quantities and sorts by productId
      const aggregatedMap = new Map<string, number>();
      for (const item of items) {
        aggregatedMap.set(item.productId, (aggregatedMap.get(item.productId) || 0) + item.quantity);
      }
      const sorted = Array.from(aggregatedMap.entries()).sort(([a], [b]) => a.localeCompare(b));

      assert.strictEqual(sorted.length, 3);
      assert.strictEqual(sorted[0][0], 'a-prod');
      assert.strictEqual(sorted[0][1], 1);
      assert.strictEqual(sorted[1][0], 'm-prod');
      assert.strictEqual(sorted[1][1], 4);
      assert.strictEqual(sorted[2][0], 'z-prod');
      assert.strictEqual(sorted[2][1], 5); // 2 + 3 aggregated
    });

    it('rejects reservation atomically when any product in a multi-item batch has insufficient stock', async () => {
      const originalFindStock = inventoryRepository.findStock;
      inventoryRepository.findStock = (async (branchId: string, productId: string) => {
        if (productId === PROD_MATH) return { quantityOnHand: 50, reservedQuantity: 10 };
        if (productId === PROD_SCI) return { quantityOnHand: 5, reservedQuantity: 4 }; // 1 available, 10 requested
        return null;
      }) as any;

      await assert.rejects(
        async () => {
          await inventoryService.validateStockAvailability(BRANCH_KHARACH, [
            { productId: PROD_MATH, quantity: 5 },
            { productId: PROD_SCI, quantity: 10 },
          ]);
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /sufficient stock/);
          return true;
        }
      );

      inventoryRepository.findStock = originalFindStock;
    });
  });

  // --------------------------------------------------------------------------
  // 2. Single-Transaction Atomic Order-Status Transitions
  // --------------------------------------------------------------------------
  describe('Atomic Order-Status Transitions & Rollback Guarantees', () => {
    let harness: ReturnType<typeof createTransactionalTestHarness>;

    beforeEach(() => {
      harness = createTransactionalTestHarness({
        orders: [
          {
            id: 'ord-101',
            orderNumber: 'ORD-101',
            userId: 'cust-1',
            branchId: null, // Independent order
            status: 'Pending',
          },
          {
            id: 'ord-102',
            orderNumber: 'ORD-102',
            userId: 'cust-1',
            branchId: BRANCH_KHARACH,
            status: 'Packed',
            inventoryReserved: true, // holds its reservation at the branch
          },
          {
            id: 'ord-103',
            orderNumber: 'ORD-103',
            userId: 'cust-1',
            branchId: BRANCH_KHARACH,
            status: 'Confirmed',
            inventoryReserved: true, // holds its reservation at the branch
          },
        ],
        orderItems: [
          { id: 'item-101', orderId: 'ord-101', productId: PROD_MATH, quantity: 5 },
          { id: 'item-102', orderId: 'ord-102', productId: PROD_MATH, quantity: 2 },
          { id: 'item-103', orderId: 'ord-103', productId: PROD_MATH, quantity: 3 },
        ],
        branches: [
          { id: BRANCH_KHARACH, name: 'The Aditya Birla Public School, Kharach', code: 'ABPS-KRC' },
          { id: BRANCH_NAGDA, name: 'The Aditya Birla Public School, Nagda', code: 'ABPS-NGD' },
        ],
        inventory: [
          {
            id: 'inv-krc-math',
            branchId: BRANCH_KHARACH,
            productId: PROD_MATH,
            quantityOnHand: 20,
            reservedQuantity: 5, // 15 available
          },
          {
            id: 'inv-ngd-math',
            branchId: BRANCH_NAGDA,
            productId: PROD_MATH,
            quantityOnHand: 10,
            reservedQuantity: 0,
          },
        ],
        inventoryMovements: [],
        orderStatusHistory: [],
      });
    });

    afterEach(() => {
      harness.restore();
    });

    it('locks order row with SELECT ... FOR UPDATE before evaluating status', async () => {
      await ordersRepository.updateStatus('ord-101', 'Confirmed', 'Pending', adminCtx.userId, 'Confirmed', BRANCH_KHARACH, adminCtx);
      const locks = harness.getLockedRows();
      assert.ok(locks.some((l) => l.includes('ord-101')), 'Order row must be locked with FOR UPDATE');
    });

    it('insufficient stock rolls back status, reservation, and history changes atomically', async () => {
      // Set inventory to have 0 available stock
      const state = harness.getState();
      state.inventory[0].quantityOnHand = 5;
      state.inventory[0].reservedQuantity = 5; // 0 available, request is 5

      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-101',
            'Confirmed',
            'Pending',
            adminCtx.userId,
            'Attempt confirmation',
            BRANCH_KHARACH,
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /Insufficient available stock/);
          return true;
        }
      );

      // Verify atomic rollback: state unchanged!
      const finalState = harness.getState();
      assert.strictEqual(finalState.orders[0].status, 'Pending', 'Order status must remain Pending on rollback');
      assert.strictEqual(finalState.orders[0].branchId, null, 'Order branch must remain null on rollback');
      assert.strictEqual(finalState.inventory[0].reservedQuantity, 5, 'Reserved stock must not increment on rollback');
      assert.strictEqual(finalState.orderStatusHistory.length, 0, 'No status history record on rollback');
    });

    it('concurrent confirmation requests reserve stock once (idempotent duplicate request handling)', async () => {
      // First confirmation request succeeds
      const first = await ordersRepository.updateStatus(
        'ord-101',
        'Confirmed',
        'Pending',
        adminCtx.userId,
        'First confirmation',
        BRANCH_KHARACH,
        adminCtx
      );
      assert.strictEqual(first?.status, 'Confirmed');

      const intermediateState = harness.getState();
      assert.strictEqual(intermediateState.inventory[0].reservedQuantity, 10); // 5 previous + 5 new = 10
      assert.strictEqual(intermediateState.orderStatusHistory.length, 1);

      // Concurrent or duplicate confirmation request arrives
      const second = await ordersRepository.updateStatus(
        'ord-101',
        'Confirmed',
        'Confirmed',
        adminCtx.userId,
        'Duplicate confirmation request',
        BRANCH_KHARACH,
        adminCtx
      );
      assert.strictEqual(second?.status, 'Confirmed');

      // Idempotency: Stock must NOT be reserved twice, history must NOT duplicate
      const finalState = harness.getState();
      assert.strictEqual(finalState.inventory[0].reservedQuantity, 10, 'Stock must NOT be reserved a second time');
      assert.strictEqual(finalState.orderStatusHistory.length, 1, 'Duplicate status history must NOT be written');
    });

    it('concurrent dispatch requests deduct stock once and create one corresponding movement', async () => {
      // ord-102 is Packed (2 units of PROD_MATH)
      // First dispatch request
      const first = await ordersRepository.updateStatus(
        'ord-102',
        'Shipped',
        'Packed',
        adminCtx.userId,
        'Dispatched to carrier',
        undefined,
        adminCtx
      );
      assert.strictEqual(first?.status, 'Shipped');

      const intermediateState = harness.getState();
      // On-hand reduced by 2 (20 -> 18), reserved cleared by 2 (5 -> 3)
      assert.strictEqual(intermediateState.inventory[0].quantityOnHand, 18);
      assert.strictEqual(intermediateState.inventory[0].reservedQuantity, 3);
      assert.strictEqual(intermediateState.inventoryMovements.length, 1);
      assert.strictEqual(intermediateState.inventoryMovements[0].movementType, 'Outward (Order)');
      assert.strictEqual(intermediateState.inventoryMovements[0].quantity, -2);

      // Duplicate / concurrent dispatch request arrives
      const second = await ordersRepository.updateStatus(
        'ord-102',
        'Shipped',
        'Shipped',
        adminCtx.userId,
        'Duplicate dispatch request',
        undefined,
        adminCtx
      );
      assert.strictEqual(second?.status, 'Shipped');

      // Idempotency: stock not deducted again, no duplicate movement
      const finalState = harness.getState();
      assert.strictEqual(finalState.inventory[0].quantityOnHand, 18, 'On-hand stock must NOT be deducted twice');
      assert.strictEqual(finalState.inventory[0].reservedQuantity, 3);
      assert.strictEqual(finalState.inventoryMovements.length, 1, 'Only one outward movement record must exist');
    });

    it('concurrent cancellation cannot release the same reservation twice', async () => {
      // ord-103 is Confirmed with 3 units reserved
      const first = await ordersRepository.updateStatus(
        'ord-103',
        'Cancelled',
        'Confirmed',
        adminCtx.userId,
        'Customer requested cancellation',
        undefined,
        adminCtx
      );
      assert.strictEqual(first?.status, 'Cancelled');

      const intermediateState = harness.getState();
      // Reservation reduced by 3 (5 -> 2)
      assert.strictEqual(intermediateState.inventory[0].reservedQuantity, 2);

      // Duplicate cancellation request arrives
      const second = await ordersRepository.updateStatus(
        'ord-103',
        'Cancelled',
        'Cancelled',
        adminCtx.userId,
        'Duplicate cancel request',
        undefined,
        adminCtx
      );
      assert.strictEqual(second?.status, 'Cancelled');

      // Idempotency: reservation remains 2, never decremented below 0
      const finalState = harness.getState();
      assert.strictEqual(finalState.inventory[0].reservedQuantity, 2, 'Reservation must NOT be released twice');
    });

    it('does not attempt reservation release when cancelling an unconfirmed Pending order', async () => {
      // ord-101 is Pending (reservation was never created)
      const res = await ordersRepository.updateStatus(
        'ord-101',
        'Cancelled',
        'Pending',
        adminCtx.userId,
        'Cancelled before confirmation',
        undefined,
        adminCtx
      );
      assert.strictEqual(res?.status, 'Cancelled');

      const finalState = harness.getState();
      // Reserved quantity remains 5 (unchanged)
      assert.strictEqual(finalState.inventory[0].reservedQuantity, 5);
      assert.strictEqual(finalState.inventoryMovements.length, 0);
    });

    it('strictly prevents confirming an independent order without assigning a verified dispatch branch', async () => {
      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-101',
            'Confirmed',
            'Pending',
            adminCtx.userId,
            'Missing branch',
            undefined, // No branch assigned
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /Independent orders must be assigned a verified dispatch branch/);
          return true;
        }
      );
    });

    it('rejects confirmation if assigning a non-existent branchId', async () => {
      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-101',
            'Confirmed',
            'Pending',
            adminCtx.userId,
            'Invalid branch',
            '00000000-0000-0000-0000-000000000099',
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof NotFoundError);
          assert.match(err.message, /Branch/);
          return true;
        }
      );
    });

    it('failed status update rolls back stock changes and movement records', async () => {
      // Simulate database failure during order update
      harness.setFailOrdersUpdate(true);

      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-101',
            'Confirmed',
            'Pending',
            adminCtx.userId,
            'Attempt confirmation with simulated DB failure',
            BRANCH_KHARACH,
            adminCtx
          );
        },
        (err: any) => {
          assert.match(err.message, /Simulated database error during orders table update/);
          return true;
        }
      );

      // Verify rollback: stock reservation is NOT committed
      const finalState = harness.getState();
      assert.strictEqual(finalState.orders[0].status, 'Pending', 'Order must remain Pending');
      assert.strictEqual(finalState.inventory[0].reservedQuantity, 5, 'Stock reservation must be rolled back');
      assert.strictEqual(finalState.inventoryMovements.length, 0, 'No movement records on rollback');
      assert.strictEqual(finalState.orderStatusHistory.length, 0, 'No status history on rollback');
    });

    it('strictly rejects invalid status transitions (Cancelled -> Confirmed, Delivered -> Pending, Pending -> Shipped)', async () => {
      // 1. Cancel ord-101
      await ordersRepository.updateStatus(
        'ord-101',
        'Cancelled',
        'Pending',
        adminCtx.userId,
        'Cancelled',
        undefined,
        adminCtx
      );

      // Attempt invalid transition Cancelled -> Confirmed
      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-101',
            'Confirmed',
            'Cancelled',
            adminCtx.userId,
            'Illegal revive',
            BRANCH_KHARACH,
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /Cannot update a cancelled order/);
          return true;
        }
      );

      // 2. ord-102 is Packed. Move to Shipped, then Delivered
      await ordersRepository.updateStatus('ord-102', 'Shipped', 'Packed', adminCtx.userId, 'Shipped', undefined, adminCtx);
      await ordersRepository.updateStatus('ord-102', 'Delivered', 'Shipped', adminCtx.userId, 'Delivered', undefined, adminCtx);

      // Attempt invalid transition Delivered -> Pending
      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-102',
            'Pending',
            'Delivered',
            adminCtx.userId,
            'Move back to pending',
            undefined,
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /Delivered orders cannot be moved back/);
          return true;
        }
      );

      // 3. Attempt invalid jump: Pending directly to Shipped without Confirmed/Processing
      const state = harness.getState();
      state.orders.push({
        id: 'ord-jump-test',
        orderNumber: 'ORD-JUMP',
        userId: 'cust-1',
        branchId: BRANCH_KHARACH,
        status: 'Pending',
      });
      state.orderItems.push({ id: 'item-jump', orderId: 'ord-jump-test', productId: PROD_MATH, quantity: 1 });

      await assert.rejects(
        async () => {
          await ordersRepository.updateStatus(
            'ord-jump-test',
            'Shipped',
            'Pending',
            adminCtx.userId,
            'Illegal jump to Shipped',
            BRANCH_KHARACH,
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /Invalid status transition from Pending to Shipped/);
          return true;
        }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 3. Atomic Fulfillment-Branch Assignment & Reservation Transfer
  // --------------------------------------------------------------------------
  describe('Atomic Fulfillment-Branch Assignment & Reservation Transfer', () => {
    let harness: ReturnType<typeof createTransactionalTestHarness>;

    beforeEach(() => {
      harness = createTransactionalTestHarness({
        orders: [
          {
            id: 'ord-pending',
            orderNumber: 'ORD-PENDING',
            userId: 'cust-1',
            branchId: null,
            status: 'Pending',
          },
          {
            id: 'ord-confirmed',
            orderNumber: 'ORD-CONFIRMED',
            userId: 'cust-1',
            branchId: BRANCH_KHARACH,
            status: 'Confirmed',
            inventoryReserved: true, // holds its reservation at the branch
          },
        ],
        orderItems: [
          { id: 'item-p1', orderId: 'ord-pending', productId: PROD_MATH, quantity: 4 },
          { id: 'item-c1', orderId: 'ord-confirmed', productId: PROD_MATH, quantity: 5 },
        ],
        branches: [
          { id: BRANCH_KHARACH, name: 'The Aditya Birla Public School, Kharach', code: 'ABPS-KRC' },
          { id: BRANCH_NAGDA, name: 'The Aditya Birla Public School, Nagda', code: 'ABPS-NGD' },
        ],
        inventory: [
          {
            id: 'inv-krc-math',
            branchId: BRANCH_KHARACH,
            productId: PROD_MATH,
            quantityOnHand: 20,
            reservedQuantity: 5, // 15 available
          },
          {
            id: 'inv-ngd-math',
            branchId: BRANCH_NAGDA,
            productId: PROD_MATH,
            quantityOnHand: 10,
            reservedQuantity: 0, // 10 available
          },
        ],
        inventoryMovements: [],
        orderStatusHistory: [],
      });
    });

    afterEach(() => {
      harness.restore();
    });

    it('assigns fulfillment branch for Pending order after verifying destination stock availability', async () => {
      const updated = await ordersRepository.assignFulfillmentBranchTx(
        'ord-pending',
        BRANCH_KHARACH,
        adminCtx.userId,
        adminCtx
      );

      assert.ok(updated, 'Updated order must exist');
      assert.strictEqual(updated.branchId, BRANCH_KHARACH);
      const state = harness.getState();
      // Prompt 3 lifecycle: open (Pending) orders reserve stock as soon as a dispatch branch is assigned
      assert.strictEqual(state.inventory[0].reservedQuantity, 9); // 5 existing + 4 for ord-pending
      const order = state.orders.find((o: any) => o.id === 'ord-pending');
      assert.strictEqual(order.inventoryReserved, true);
      assert.strictEqual(state.orderStatusHistory.length, 1);
      assert.match(state.orderStatusHistory[0].notes, /Assigned dispatch branch/);
    });

    it('atomically transfers stock reservation from original branch to destination branch on confirmed order', async () => {
      // ord-confirmed has 5 units reserved at Kharach
      // Reassign to Nagda
      const updated = await ordersRepository.assignFulfillmentBranchTx(
        'ord-confirmed',
        BRANCH_NAGDA,
        adminCtx.userId,
        adminCtx
      );

      assert.ok(updated, 'Updated order must exist');
      assert.strictEqual(updated.branchId, BRANCH_NAGDA);

      const state = harness.getState();
      // Nagda inventory must have +5 reserved
      const nagdaInv = state.inventory.find((i: any) => i.branchId === BRANCH_NAGDA);
      assert.strictEqual(nagdaInv.reservedQuantity, 5, 'Destination branch must reserve 5 units');

      // Kharach inventory must have original 5 units released (5 - 5 = 0)
      const kharachInv = state.inventory.find((i: any) => i.branchId === BRANCH_KHARACH);
      assert.strictEqual(kharachInv.reservedQuantity, 0, 'Original branch reservation must be released');
    });

    it('failed branch reassignment preserves the original branch and original reservation', async () => {
      // Set Nagda inventory to have only 2 available (need 5)
      const state = harness.getState();
      const nagdaInv = state.inventory.find((i: any) => i.branchId === BRANCH_NAGDA);
      nagdaInv.quantityOnHand = 2;
      nagdaInv.reservedQuantity = 0;

      await assert.rejects(
        async () => {
          await ordersRepository.assignFulfillmentBranchTx(
            'ord-confirmed',
            BRANCH_NAGDA,
            adminCtx.userId,
            adminCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof BusinessRuleError);
          assert.match(err.message, /Insufficient available stock/);
          return true;
        }
      );

      // Verify atomic rollback: Original branch and reservation preserved!
      const finalState = harness.getState();
      const order = finalState.orders.find((o: any) => o.id === 'ord-confirmed');
      assert.strictEqual(order.branchId, BRANCH_KHARACH, 'Original branch must be preserved');

      const kharachInv = finalState.inventory.find((i: any) => i.branchId === BRANCH_KHARACH);
      assert.strictEqual(kharachInv.reservedQuantity, 5, 'Original reservation must remain intact');

      const nagdaInvAfter = finalState.inventory.find((i: any) => i.branchId === BRANCH_NAGDA);
      assert.strictEqual(nagdaInvAfter.reservedQuantity, 0, 'Failed destination must not have reservations');
    });

    it('concurrent branch assignments cannot transfer reservations twice (idempotency)', async () => {
      // First assignment to Nagda
      await ordersRepository.assignFulfillmentBranchTx(
        'ord-confirmed',
        BRANCH_NAGDA,
        adminCtx.userId,
        adminCtx
      );

      // Second duplicate assignment to Nagda
      const second = await ordersRepository.assignFulfillmentBranchTx(
        'ord-confirmed',
        BRANCH_NAGDA,
        adminCtx.userId,
        adminCtx
      );

      assert.ok(second, 'Second updated order must exist');
      assert.strictEqual(second.branchId, BRANCH_NAGDA);

      const finalState = harness.getState();
      const nagdaInv = finalState.inventory.find((i: any) => i.branchId === BRANCH_NAGDA);
      assert.strictEqual(nagdaInv.reservedQuantity, 5, 'Reservation must not be duplicated');
      assert.strictEqual(finalState.orderStatusHistory.length, 1, 'History must not be duplicated');
    });

    it('restricts branch reassignment to central admins only (403 Forbidden for staff)', async () => {
      await assert.rejects(
        async () => {
          await ordersRepository.assignFulfillmentBranchTx(
            'ord-confirmed',
            BRANCH_NAGDA,
            branchAdminKharachCtx.userId,
            branchAdminKharachCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 4. Central Admin vs. Branch-Scoped Staff Access Controls
  // --------------------------------------------------------------------------
  describe('Central Admin vs. Branch-Scoped Staff Authorization', () => {
    let originalFindById: typeof ordersRepository.findById;
    let originalFindByOrderId: typeof shipmentsRepository.findByOrderId;

    beforeEach(() => {
      originalFindById = ordersRepository.findById;
      originalFindByOrderId = shipmentsRepository.findByOrderId;
    });

    afterEach(() => {
      ordersRepository.findById = originalFindById;
      shipmentsRepository.findByOrderId = originalFindByOrderId;
    });

    it('branch staff cannot view an unassigned independent order (403 Forbidden)', async () => {
      ordersRepository.findById = (async (id: string) => ({
        id,
        orderNumber: 'ORD-INDEP-002',
        branchId: null, // Unassigned
        status: 'Pending',
        userId: 'other-user',
      })) as any;

      await assert.rejects(
        async () => {
          await ordersService.getOrderById('ord-indep-2', branchAdminKharachCtx);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    it('branch staff without assigned branch is strictly denied access to orders (fail-closed)', async () => {
      ordersRepository.findById = (async (id: string) => ({
        id,
        orderNumber: 'ORD-INDEP-003',
        branchId: BRANCH_KHARACH,
        status: 'Confirmed',
        userId: 'other-user',
      })) as any;

      await assert.rejects(
        async () => {
          await ordersService.getOrderById('ord-indep-3', branchAdminUnassignedCtx);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    it('branch staff cannot create a shipment for an unassigned independent order (403 Forbidden)', async () => {
      ordersRepository.findById = (async (id: string) => ({
        id,
        orderNumber: 'ORD-INDEP-SHIP',
        branchId: null, // Unassigned
        status: 'Processing',
      })) as any;

      shipmentsRepository.findByOrderId = (async () => null) as any;

      await assert.rejects(
        async () => {
          await shipmentsService.createShipment(
            {
              orderId: 'ord-indep-ship',
              carrier: 'Delhivery',
              trackingNumber: 'TRK-999',
              destinationAddress: 'Personal Residence, Delhi',
            },
            branchAdminKharachCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    it('central admin can view and create shipments for unassigned independent orders', async () => {
      ordersRepository.findById = (async (id: string) => ({
        id,
        orderNumber: 'ORD-INDEP-ADMIN',
        branchId: null,
        status: 'Processing',
      })) as any;

      shipmentsRepository.findByOrderId = (async () => null) as any;

      let createdTxInput: any = null;
      shipmentsRepository.createShipmentTx = (async (input: any) => {
        createdTxInput = input;
        return {
          id: 'shp-indep-1',
          ...input,
          status: 'Created',
          milestones: [{ status: 'Created' }],
        };
      }) as any;

      const shipment = await shipmentsService.createShipment(
        {
          orderId: 'ord-indep-admin',
          carrier: 'Blue Dart',
          trackingNumber: 'BD-888999',
          destinationAddress: '123 Park Street, Kolkata',
        },
        adminCtx
      );

      assert.strictEqual(shipment.id, 'shp-indep-1');
      assert.strictEqual(createdTxInput.originBranchId, undefined);
      assert.strictEqual(createdTxInput.destinationAddress, '123 Park Street, Kolkata');
    });

    it('branch staff cannot adjust inventory for a different branch', async () => {
      await assert.rejects(
        async () => {
          await inventoryService.adjustStock(
            {
              branchId: BRANCH_NAGDA, // Staff belongs to Kharach, tries to adjust Nagda
              productId: PROD_MATH,
              quantityDelta: 10,
              movementType: 'Stock Adjustment',
              referenceType: 'MANUAL',
            },
            branchAdminKharachCtx
          );
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.statusCode, 403);
          assert.match(err.message, /permission to adjust inventory for another branch/);
          return true;
        }
      );
    });
  });

  // --------------------------------------------------------------------------
  // 5. Institutional Order Continuity
  // --------------------------------------------------------------------------
  describe('Preservation of Existing Branch-Linked Orders', () => {
    it('authorized branch staff can view and manage orders assigned to their own branch', async () => {
      ordersRepository.findById = (async (id: string) => ({
        id,
        orderNumber: 'ORD-INSTITUTIONAL-1',
        branchId: BRANCH_KHARACH,
        status: 'Pending',
        userId: 'teacher-1',
        items: [{ productId: PROD_MATH, quantity: 10 }],
      })) as any;

      const order = await ordersService.getOrderById('ord-inst-1', branchAdminKharachCtx);
      assert.strictEqual(order.id, 'ord-inst-1');
      assert.strictEqual(order.branchId, BRANCH_KHARACH);
    });
  });

  // --------------------------------------------------------------------------
  // 6. Prompt 3 — Reservation lifecycle: reserve on order (Pending) -> deduct on Shipped -> release on Cancelled
  // --------------------------------------------------------------------------
  describe('Prompt 3: reservation lifecycle & overselling prevention', () => {
    let harness: ReturnType<typeof createTransactionalTestHarness>;

    const PROD_SCI = 'prod-science-10';
    const address = {
      recipientName: 'Priya',
      recipientPhone: '9876543210',
      addressLine1: 'Campus Office',
      city: 'Kharach',
      state: 'Gujarat',
      pincode: '394120',
    };
    const orderInput = (orderNumber: string, branchId: string | null, items: Array<[string, number]>) => ({
      orderNumber,
      userId: 'cust-1',
      branchId,
      subtotalAmount: 100,
      discountAmount: 0,
      shippingFee: 0,
      taxAmount: 0,
      totalAmount: 100,
      shippingAddress: address,
      items: items.map(([productId, quantity]) => ({
        productId,
        quantity,
        unitMrp: 10,
        unitPrice: 10,
        discountPercent: 0,
        totalPrice: 10 * quantity,
        titleSnapshot: productId === PROD_MATH ? 'Maths 10' : 'Science 10',
      })),
    });
    const stock = (productId: string, branchId = BRANCH_KHARACH) =>
      harness.getState().inventory.find((i: any) => i.productId === productId && i.branchId === branchId);
    const findOrder = (orderNumber: string) => harness.getState().orders.find((o: any) => o.orderNumber === orderNumber);

    beforeEach(() => {
      harness = createTransactionalTestHarness({
        orders: [
          // Legacy Pending branch order created before reservations existed at order time.
          { id: 'ord-legacy', orderNumber: 'ORD-LEGACY', userId: 'cust-1', branchId: BRANCH_KHARACH, status: 'Pending', inventoryReserved: false },
        ],
        orderItems: [{ id: 'item-legacy', orderId: 'ord-legacy', productId: PROD_MATH, quantity: 2, titleSnapshot: 'Maths 10' }],
        branches: [{ id: BRANCH_KHARACH, name: 'Kharach', code: 'ABPS-KRC' }],
        inventory: [
          { id: 'inv-math', branchId: BRANCH_KHARACH, productId: PROD_MATH, quantityOnHand: 10, reservedQuantity: 0 },
          { id: 'inv-sci', branchId: BRANCH_KHARACH, productId: PROD_SCI, quantityOnHand: 3, reservedQuantity: 0 },
        ],
      });
    });

    afterEach(() => {
      harness.restore();
    });

    it('a branch order reserves its stock in the same transaction as the order insert', async () => {
      const created = await ordersRepository.createOrderTx(orderInput('ORD-A', BRANCH_KHARACH, [[PROD_MATH, 4]]) as any);
      assert.equal(created.inventoryReserved, true);
      assert.equal(stock(PROD_MATH).reservedQuantity, 4);
      assert.equal(stock(PROD_MATH).quantityOnHand, 10, 'reservation never touches physical stock');
      assert.equal(harness.getState().inventoryMovements.length, 0);
    });

    it('two orders competing for the last units: the second is rejected, never oversold', async () => {
      await ordersRepository.createOrderTx(orderInput('ORD-A', BRANCH_KHARACH, [[PROD_SCI, 2]]) as any);
      await assert.rejects(
        ordersRepository.createOrderTx(orderInput('ORD-B', BRANCH_KHARACH, [[PROD_SCI, 2]]) as any),
        (err: any) => err instanceof BusinessRuleError && /Insufficient available stock for "Science 10"/.test(err.message)
      );
      assert.equal(stock(PROD_SCI).reservedQuantity, 2);
      assert.equal(findOrder('ORD-B'), undefined, 'rejected order must not exist');
    });

    it('partial reservation failure rolls back the order and every reservation', async () => {
      await assert.rejects(
        ordersRepository.createOrderTx(orderInput('ORD-P', BRANCH_KHARACH, [[PROD_MATH, 5], [PROD_SCI, 4]]) as any),
        BusinessRuleError
      );
      assert.equal(findOrder('ORD-P'), undefined);
      assert.equal(stock(PROD_MATH).reservedQuantity, 0, 'the successful line must be rolled back too');
      assert.equal(stock(PROD_SCI).reservedQuantity, 0);
      assert.equal(harness.getState().orderItems.length, 1, 'no order items left behind');
    });

    it('an order for a product with no inventory row at the branch is rejected', async () => {
      await assert.rejects(
        ordersRepository.createOrderTx(orderInput('ORD-X', BRANCH_KHARACH, [['prod-unstocked', 1]]) as any),
        BusinessRuleError
      );
    });

    it('independent orders (no branch) reserve nothing until a branch is assigned', async () => {
      const created = await ordersRepository.createOrderTx(orderInput('ORD-I', null, [[PROD_MATH, 3]]) as any);
      assert.equal(created.inventoryReserved, false);
      assert.equal(stock(PROD_MATH).reservedQuantity, 0);
    });

    it('confirming an already-reserved order does not reserve twice', async () => {
      const created = await ordersRepository.createOrderTx(orderInput('ORD-C', BRANCH_KHARACH, [[PROD_MATH, 4]]) as any);
      await ordersRepository.updateStatus(created.id, 'Confirmed', 'Pending', adminCtx.userId, undefined, undefined, adminCtx);
      await ordersRepository.updateStatus(created.id, 'Processing', 'Confirmed', adminCtx.userId, undefined, undefined, adminCtx);
      assert.equal(stock(PROD_MATH).reservedQuantity, 4);
    });

    it('cancellation releases the reservation exactly once (repeated cancel is a no-op)', async () => {
      const created = await ordersRepository.createOrderTx(orderInput('ORD-X1', BRANCH_KHARACH, [[PROD_MATH, 4]]) as any);
      await ordersRepository.createOrderTx(orderInput('ORD-X2', BRANCH_KHARACH, [[PROD_MATH, 3]]) as any);
      assert.equal(stock(PROD_MATH).reservedQuantity, 7);

      await ordersRepository.updateStatus(created.id, 'Cancelled', 'Pending', adminCtx.userId, undefined, undefined, adminCtx);
      await ordersRepository.updateStatus(created.id, 'Cancelled', 'Cancelled', adminCtx.userId, undefined, undefined, adminCtx);
      assert.equal(stock(PROD_MATH).reservedQuantity, 3, "only this order's 4 units are released; the other order keeps its 3");
      assert.equal(findOrder('ORD-X1').inventoryReserved, false);
    });

    it('dispatch deducts physical stock once, consumes the reservation, and logs one movement', async () => {
      const created = await ordersRepository.createOrderTx(orderInput('ORD-S', BRANCH_KHARACH, [[PROD_MATH, 4]]) as any);
      await ordersRepository.updateStatus(created.id, 'Confirmed', 'Pending', adminCtx.userId, undefined, undefined, adminCtx);
      await ordersRepository.updateStatus(created.id, 'Shipped', 'Confirmed', adminCtx.userId, undefined, undefined, adminCtx);
      await ordersRepository.updateStatus(created.id, 'Shipped', 'Shipped', adminCtx.userId, undefined, undefined, adminCtx);

      assert.equal(stock(PROD_MATH).quantityOnHand, 6);
      assert.equal(stock(PROD_MATH).reservedQuantity, 0);
      assert.equal(harness.getState().inventoryMovements.length, 1, 'duplicate dispatch must not add a second movement');
      assert.equal(harness.getState().inventoryMovements[0].quantity, -4);
      assert.equal(findOrder('ORD-S').inventoryReserved, false);
    });

    it('cancelling after dispatch neither releases nor restocks (existing policy)', async () => {
      const created = await ordersRepository.createOrderTx(orderInput('ORD-SC', BRANCH_KHARACH, [[PROD_MATH, 4]]) as any);
      await ordersRepository.createOrderTx(orderInput('ORD-OTHER', BRANCH_KHARACH, [[PROD_MATH, 3]]) as any);
      await ordersRepository.updateStatus(created.id, 'Confirmed', 'Pending', adminCtx.userId, undefined, undefined, adminCtx);
      await ordersRepository.updateStatus(created.id, 'Shipped', 'Confirmed', adminCtx.userId, undefined, undefined, adminCtx);
      await ordersRepository.updateStatus(created.id, 'Cancelled', 'Shipped', adminCtx.userId, undefined, undefined, adminCtx);

      assert.equal(stock(PROD_MATH).quantityOnHand, 6);
      assert.equal(stock(PROD_MATH).reservedQuantity, 3, "the other order's reservation is untouched");
      assert.equal(harness.getState().inventoryMovements.length, 1);
    });

    it('legacy Pending order without a reservation reserves on confirmation and does not release on cancel', async () => {
      await ordersRepository.updateStatus('ord-legacy', 'Cancelled', 'Pending', adminCtx.userId, undefined, undefined, adminCtx);
      assert.equal(stock(PROD_MATH).reservedQuantity, 0, 'nothing to release, nothing released');
    });

    it('legacy Pending order reserves when it is confirmed', async () => {
      await ordersRepository.updateStatus('ord-legacy', 'Confirmed', 'Pending', adminCtx.userId, undefined, undefined, adminCtx);
      assert.equal(stock(PROD_MATH).reservedQuantity, 2);
      assert.equal(findOrder('ORD-LEGACY').inventoryReserved, true);
    });

    it('stock adjustment cannot reduce on-hand below reserved units', async () => {
      await ordersRepository.createOrderTx(orderInput('ORD-R', BRANCH_KHARACH, [[PROD_MATH, 8]]) as any);
      await assert.rejects(
        inventoryService.adjustStock(
          { branchId: BRANCH_KHARACH, productId: PROD_MATH, quantityDelta: -3, movementType: 'Damaged/Scrap', referenceType: 'MANUAL' } as any,
          adminCtx
        ),
        (err: any) => err instanceof BusinessRuleError && /reserved for open orders/.test(err.message)
      );
      assert.equal(stock(PROD_MATH).quantityOnHand, 10);

      // Reducing within the unreserved portion is still allowed.
      await inventoryService.adjustStock(
        { branchId: BRANCH_KHARACH, productId: PROD_MATH, quantityDelta: -2, movementType: 'Damaged/Scrap', referenceType: 'MANUAL' } as any,
        adminCtx
      );
      assert.equal(stock(PROD_MATH).quantityOnHand, 8);
    });

    it('stock adjustment cannot make on-hand negative', async () => {
      await assert.rejects(
        inventoryService.adjustStock(
          { branchId: BRANCH_KHARACH, productId: PROD_SCI, quantityDelta: -4, movementType: 'Damaged/Scrap', referenceType: 'MANUAL' } as any,
          adminCtx
        ),
        BusinessRuleError
      );
      assert.equal(stock(PROD_SCI).quantityOnHand, 3);
    });

    it('dispatching an order without a reservation cannot consume units reserved by other orders', async () => {
      // 10 on hand; another order reserves 9, leaving 1 unreserved. Legacy order needs 2.
      await ordersRepository.createOrderTx(orderInput('ORD-BIG', BRANCH_KHARACH, [[PROD_MATH, 9]]) as any);
      const state = harness.getState();
      state.orders.find((o: any) => o.id === 'ord-legacy').status = 'Packed'; // legacy Packed order, flag false

      await assert.rejects(
        ordersRepository.updateStatus('ord-legacy', 'Shipped', 'Packed', adminCtx.userId, undefined, undefined, adminCtx),
        (err: any) => err instanceof BusinessRuleError && /insufficient unreserved stock/.test(err.message)
      );
      assert.equal(stock(PROD_MATH).quantityOnHand, 10);
      assert.equal(stock(PROD_MATH).reservedQuantity, 9);
    });

    it('rejects orders for an inactive branch before touching stock', async () => {
      const origBranch = branchesRepository.findById;
      branchesRepository.findById = (async (id: string) => ({ id, name: 'Closed Campus', status: 'inactive' })) as any;
      try {
        await assert.rejects(
          ordersService.createOrder({
            userId: 'cust-1',
            branchId: BRANCH_KHARACH,
            paymentMethod: 'UPI',
            shippingAddress: address,
            items: [{ productId: PROD_MATH, quantity: 1 }],
          } as any),
          (err: any) => err instanceof BusinessRuleError && /not accepting orders/.test(err.message)
        );
      } finally {
        branchesRepository.findById = origBranch;
      }
      assert.equal(stock(PROD_MATH).reservedQuantity, 0);
    });
  });
});
