import './setup';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { client } from '../src/db/client';
import { ordersRepository } from '../src/server/repositories/orders.repository';
import { shipmentsService } from '../src/server/services/shipments.service';
import { inventoryService } from '../src/server/services/inventory.service';
import { BusinessRuleError } from '../src/server/errors';
import { AuthContext } from '../src/server/auth/types';

/**
 * ABPS Books — PostgreSQL Concurrency & Real Transaction Integration Suite
 *
 * SAFETY INVARIANT:
 * This test suite REQUIRES an explicitly isolated TEST_DATABASE_URL.
 * It will NEVER run against the primary DATABASE_URL or production Supabase cluster.
 */

function isSafeLocalTestDb(urlStr?: string): boolean {
  if (!urlStr || urlStr.trim() === '') return false;
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const dbName = parsed.pathname.replace(/^\//, '');
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    const isTestDb = dbName === 'abps_books_test';
    const isNotSupabase = !urlStr.toLowerCase().includes('supabase');
    return isLocal && isTestDb && isNotSupabase;
  } catch {
    return false;
  }
}

const testDbUrl = process.env.TEST_DATABASE_URL;
const isIsolatedTestDbConfigured = isSafeLocalTestDb(testDbUrl);

describe('PostgreSQL Staging Integration: Concurrency & Transaction Boundaries', () => {
  if (!isIsolatedTestDbConfigured) {
    it('SKIPPED: Dedicated isolated test database not configured (TEST_DATABASE_URL required). Refusing to run integration tests against production or unverified database.', () => {
      assert.ok(true, 'Skipped safely due to absence of dedicated isolated TEST_DATABASE_URL');
    });
    return;
  }

  let primaryClient: ReturnType<typeof postgres>;
  let concurrentClient: ReturnType<typeof postgres>;

  const adminCtx: AuthContext = {
    userId: '00000000-0000-0000-0000-000000000001',
    email: 'admin@abpsbooks.test',
    role: 'admin',
    isStaff: true,
  };

  const BRANCH_KHARACH = '11111111-1111-1111-1111-111111111111';
  const BRANCH_NAGDA = '22222222-2222-2222-2222-222222222222';
  const PROD_MATH = '33333333-3333-3333-3333-333333333333';
  const PROD_SCI = '44444444-4444-4444-4444-444444444444';

  before(async () => {
    if (!testDbUrl) return;

    // Establish two independent connection pools to test real multi-connection locks
    primaryClient = postgres(testDbUrl, { max: 3, prepare: false });
    concurrentClient = postgres(testDbUrl, { max: 3, prepare: false });
  });

  after(async () => {
    if (primaryClient) await primaryClient.end({ timeout: 2 });
    if (concurrentClient) await concurrentClient.end({ timeout: 2 });
    if (client) await client.end({ timeout: 2 });
  });

  beforeEach(async () => {
    // Clean test data before each run
    await primaryClient`DELETE FROM inventory_movements WHERE reference_id LIKE 'TEST-ORD-%'`;
    await primaryClient`DELETE FROM shipment_milestones WHERE shipment_id IN (SELECT id FROM shipments WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'TEST-ORD-%'))`;
    await primaryClient`DELETE FROM shipments WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'TEST-ORD-%')`;
    await primaryClient`DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'TEST-ORD-%')`;
    await primaryClient`DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'TEST-ORD-%')`;
    await primaryClient`DELETE FROM order_shipping_addresses WHERE order_id IN (SELECT id FROM orders WHERE order_number LIKE 'TEST-ORD-%')`;
    await primaryClient`DELETE FROM orders WHERE order_number LIKE 'TEST-ORD-%'`;
    await primaryClient`DELETE FROM inventory WHERE branch_id IN (${BRANCH_KHARACH}, ${BRANCH_NAGDA})`;
    await primaryClient`DELETE FROM products WHERE id IN (${PROD_MATH}, ${PROD_SCI})`;
    await primaryClient`DELETE FROM categories WHERE id = '55555555-5555-5555-5555-555555555555'`;
    await primaryClient`DELETE FROM branches WHERE id IN (${BRANCH_KHARACH}, ${BRANCH_NAGDA})`;
    await primaryClient`DELETE FROM user_roles WHERE user_id = ${adminCtx.userId}`;
    await primaryClient`DELETE FROM auth_users WHERE id = ${adminCtx.userId}`;

    // Seed test master data
    await primaryClient`
      INSERT INTO roles (id, name, description)
      VALUES ('admin', 'Administrator', 'Central Administrator')
      ON CONFLICT (id) DO NOTHING
    `;

    await primaryClient`
      INSERT INTO auth_users (id, email, full_name)
      VALUES (${adminCtx.userId}, ${adminCtx.email ?? 'admin@abpsbooks.test'}, 'Staging Admin')
      ON CONFLICT (id) DO NOTHING
    `;

    await primaryClient`
      INSERT INTO user_roles (user_id, role_id)
      VALUES (${adminCtx.userId}, 'admin')
      ON CONFLICT (user_id, role_id) DO NOTHING
    `;

    await primaryClient`
      INSERT INTO categories (id, name, slug)
      VALUES ('55555555-5555-5555-5555-555555555555', 'Test Textbooks', 'test-textbooks')
      ON CONFLICT (id) DO NOTHING
    `;

    await primaryClient`
      INSERT INTO branches (id, name, code, zone, address_line1, city, state, pincode, contact_email, contact_phone, status)
      VALUES
        (${BRANCH_KHARACH}, 'ABPS Kharach Staging', 'ABPS-KRC', 'West', 'Campus Road', 'Kharach', 'Gujarat', '394115', 'kharach@abps.edu', '9876543210', 'active'),
        (${BRANCH_NAGDA}, 'ABPS Nagda Staging', 'ABPS-NGD', 'West', 'Birlagram', 'Nagda', 'Madhya Pradesh', '456331', 'nagda@abps.edu', '9876543211', 'active')
      ON CONFLICT (id) DO NOTHING
    `;

    await primaryClient`
      INSERT INTO products (
        id, title, isbn, sku, category_id, publisher, author, edition, academic_year, grade, subject, mrp, selling_price, status
      )
      VALUES
        (${PROD_MATH}, 'Real Test Math 10', '978000000001', 'SKU-M10', '55555555-5555-5555-5555-555555555555', 'ABPS Press', 'NCERT', '2026', '2026-2027', 'Class 10', 'Mathematics', '450.00', '405.00', 'in_stock'),
        (${PROD_SCI}, 'Real Test Science 10', '978000000002', 'SKU-S10', '55555555-5555-5555-5555-555555555555', 'ABPS Press', 'NCERT', '2026', '2026-2027', 'Class 10', 'Science', '500.00', '450.00', 'in_stock')
      ON CONFLICT (id) DO NOTHING
    `;

    await primaryClient`
      INSERT INTO inventory (id, branch_id, product_id, quantity_on_hand, reserved_quantity, reorder_threshold)
      VALUES
        (gen_random_uuid(), ${BRANCH_KHARACH}, ${PROD_MATH}, 20, 0, 5),
        (gen_random_uuid(), ${BRANCH_KHARACH}, ${PROD_SCI}, 15, 0, 5),
        (gen_random_uuid(), ${BRANCH_NAGDA}, ${PROD_MATH}, 10, 0, 5),
        (gen_random_uuid(), ${BRANCH_NAGDA}, ${PROD_SCI}, 10, 0, 5)
    `;
  });

  it('1. Simultaneous confirmation requests on separate PostgreSQL connections reserve stock once', async () => {
    // Create Pending order
    const orderNumber = 'TEST-ORD-CONCUR-01';
    const [order] = await primaryClient`
      INSERT INTO orders (order_number, user_id, branch_id, status, payment_status, subtotal_amount, total_amount)
      VALUES (${orderNumber}, ${adminCtx.userId}, ${BRANCH_KHARACH}, 'Pending', 'Paid', '450.00', '450.00')
      RETURNING id
    `;

    await primaryClient`
      INSERT INTO order_items (order_id, product_id, quantity, unit_mrp, unit_price, total_price, title_snapshot, isbn_snapshot, sku_snapshot)
      VALUES (${order.id}, ${PROD_MATH}, 5, '450.00', '450.00', '2250.00', 'Math 10', '978000000001', 'SKU-M10')
    `;

    // Fire two simultaneous confirmation requests on separate connections
    const [res1, res2] = await Promise.all([
      ordersRepository.updateStatus(order.id, 'Confirmed', 'Pending', adminCtx.userId, 'Conf 1', BRANCH_KHARACH, adminCtx),
      ordersRepository.updateStatus(order.id, 'Confirmed', 'Pending', adminCtx.userId, 'Conf 2', BRANCH_KHARACH, adminCtx),
    ]);

    assert.ok(res1 && res2);

    // Verify database state: Stock must be reserved exactly once (5 units)
    const [stock] = await primaryClient`
      SELECT quantity_on_hand, reserved_quantity
      FROM inventory
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    assert.strictEqual(stock.quantity_on_hand, 20);
    assert.strictEqual(stock.reserved_quantity, 5, 'Stock must only be reserved once (5 units)');

    // Verify order_status_history has exactly 1 Confirmed record
    const history = await primaryClient`
      SELECT * FROM order_status_history WHERE order_id = ${order.id} AND new_status = 'Confirmed'
    `;
    assert.strictEqual(history.length, 1, 'Only one status history record should be created');
  });

  it('2. Simultaneous dispatch requests deduct stock once and write exactly one movement record', async () => {
    const orderNumber = 'TEST-ORD-CONCUR-02';
    const [order] = await primaryClient`
      INSERT INTO orders (order_number, user_id, branch_id, status, payment_status, subtotal_amount, total_amount, inventory_reserved)
      VALUES (${orderNumber}, ${adminCtx.userId}, ${BRANCH_KHARACH}, 'Confirmed', 'Paid', '450.00', '450.00', true)
      RETURNING id
    `;

    await primaryClient`
      INSERT INTO order_items (order_id, product_id, quantity, unit_mrp, unit_price, total_price, title_snapshot, isbn_snapshot, sku_snapshot)
      VALUES (${order.id}, ${PROD_MATH}, 4, '450.00', '450.00', '1800.00', 'Math 10', '978000000001', 'SKU-M10')
    `;

    // Set initial reservation to 4
    await primaryClient`
      UPDATE inventory
      SET reserved_quantity = 4
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    // Fire two simultaneous dispatch requests
    const [d1, d2] = await Promise.all([
      ordersRepository.updateStatus(order.id, 'Shipped', 'Confirmed', adminCtx.userId, 'Dispatch 1', BRANCH_KHARACH, adminCtx),
      ordersRepository.updateStatus(order.id, 'Shipped', 'Confirmed', adminCtx.userId, 'Dispatch 2', BRANCH_KHARACH, adminCtx),
    ]);

    assert.ok(d1 && d2);

    // Verify stock: 20 on hand - 4 dispatched = 16 on hand; 4 reserved - 4 dispatched = 0 reserved
    const [stock] = await primaryClient`
      SELECT quantity_on_hand, reserved_quantity
      FROM inventory
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    assert.strictEqual(stock.quantity_on_hand, 16, 'On-hand quantity must be deducted exactly once (20 - 4 = 16)');
    assert.strictEqual(stock.reserved_quantity, 0, 'Reserved quantity must be decremented exactly once (4 - 4 = 0)');

    // Verify movement record count
    const movements = await primaryClient`
      SELECT * FROM inventory_movements WHERE reference_id = ${orderNumber}
    `;
    assert.strictEqual(movements.length, 1, 'Exactly one outward inventory movement must be recorded');
  });

  it('3. Duplicate cancellation requests release reservation exactly once', async () => {
    const orderNumber = 'TEST-ORD-CONCUR-03';
    const [order] = await primaryClient`
      INSERT INTO orders (order_number, user_id, branch_id, status, payment_status, subtotal_amount, total_amount, inventory_reserved)
      VALUES (${orderNumber}, ${adminCtx.userId}, ${BRANCH_KHARACH}, 'Confirmed', 'Paid', '450.00', '450.00', true)
      RETURNING id
    `;

    await primaryClient`
      INSERT INTO order_items (order_id, product_id, quantity, unit_mrp, unit_price, total_price, title_snapshot, isbn_snapshot, sku_snapshot)
      VALUES (${order.id}, ${PROD_MATH}, 6, '450.00', '450.00', '2700.00', 'Math 10', '978000000001', 'SKU-M10')
    `;

    await primaryClient`
      UPDATE inventory
      SET reserved_quantity = 6
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    // Fire duplicate cancellations
    const [c1, c2] = await Promise.all([
      ordersRepository.updateStatus(order.id, 'Cancelled', 'Confirmed', adminCtx.userId, 'Cancel 1', BRANCH_KHARACH, adminCtx),
      ordersRepository.updateStatus(order.id, 'Cancelled', 'Confirmed', adminCtx.userId, 'Cancel 2', BRANCH_KHARACH, adminCtx),
    ]);

    assert.ok(c1 && c2);

    const [stock] = await primaryClient`
      SELECT quantity_on_hand, reserved_quantity
      FROM inventory
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    assert.strictEqual(stock.quantity_on_hand, 20, 'On-hand quantity must remain unchanged');
    assert.strictEqual(stock.reserved_quantity, 0, 'Reservation must be released down to 0, not negative');
  });

  it('4. Insufficient stock transaction rolls back status, reservation, and history', async () => {
    const orderNumber = 'TEST-ORD-CONCUR-04';
    const [order] = await primaryClient`
      INSERT INTO orders (order_number, user_id, branch_id, status, payment_status, subtotal_amount, total_amount)
      VALUES (${orderNumber}, ${adminCtx.userId}, ${BRANCH_KHARACH}, 'Pending', 'Paid', '450.00', '450.00')
      RETURNING id
    `;

    // Request 50 units (only 20 available)
    await primaryClient`
      INSERT INTO order_items (order_id, product_id, quantity, unit_mrp, unit_price, total_price, title_snapshot, isbn_snapshot, sku_snapshot)
      VALUES (${order.id}, ${PROD_MATH}, 50, '450.00', '450.00', '22500.00', 'Math 10', '978000000001', 'SKU-M10')
    `;

    await assert.rejects(
      async () => {
        await ordersRepository.updateStatus(order.id, 'Confirmed', 'Pending', adminCtx.userId, 'Attempt', BRANCH_KHARACH, adminCtx);
      },
      (err: any) => {
        assert.ok(err instanceof BusinessRuleError);
        assert.match(err.message, /Insufficient available stock/);
        return true;
      }
    );

    // Verify complete rollback in PostgreSQL
    const [orderAfter] = await primaryClient`SELECT status FROM orders WHERE id = ${order.id}`;
    assert.strictEqual(orderAfter.status, 'Pending', 'Order status must remain Pending');

    const [stockAfter] = await primaryClient`
      SELECT reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;
    assert.strictEqual(stockAfter.reserved_quantity, 0, 'Zero units should be reserved');

    const history = await primaryClient`SELECT * FROM order_status_history WHERE order_id = ${order.id}`;
    assert.strictEqual(history.length, 0, 'No history record should be written');
  });

  it('5. Failed branch reassignment due to insufficient destination stock preserves original reservation', async () => {
    const orderNumber = 'TEST-ORD-CONCUR-05';
    const [order] = await primaryClient`
      INSERT INTO orders (order_number, user_id, branch_id, status, payment_status, subtotal_amount, total_amount, inventory_reserved)
      VALUES (${orderNumber}, ${adminCtx.userId}, ${BRANCH_KHARACH}, 'Confirmed', 'Paid', '450.00', '450.00', true)
      RETURNING id
    `;

    await primaryClient`
      INSERT INTO order_items (order_id, product_id, quantity, unit_mrp, unit_price, total_price, title_snapshot, isbn_snapshot, sku_snapshot)
      VALUES (${order.id}, ${PROD_MATH}, 15, '450.00', '450.00', '6750.00', 'Math 10', '978000000001', 'SKU-M10')
    `;

    // 15 reserved at Kharach (20 on hand)
    await primaryClient`
      UPDATE inventory
      SET reserved_quantity = 15
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    // Destination Nagda has only 10 on hand (needs 15) -> Will fail
    await assert.rejects(
      async () => {
        await ordersRepository.assignFulfillmentBranchTx(order.id, BRANCH_NAGDA, adminCtx.userId, adminCtx);
      },
      (err: any) => {
        assert.ok(err instanceof BusinessRuleError);
        assert.match(err.message, /Insufficient available stock/);
        return true;
      }
    );

    // Verify original branch and reservation remain intact
    const [orderAfter] = await primaryClient`SELECT branch_id FROM orders WHERE id = ${order.id}`;
    assert.strictEqual(orderAfter.branch_id, BRANCH_KHARACH, 'Original branch must be preserved');

    const [kharachStock] = await primaryClient`
      SELECT reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;
    assert.strictEqual(kharachStock.reserved_quantity, 15, 'Original reservation must remain intact');

    const [nagdaStock] = await primaryClient`
      SELECT reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_NAGDA} AND product_id = ${PROD_MATH}
    `;
    assert.strictEqual(nagdaStock.reserved_quantity, 0, 'Destination branch must not have acquired reservations');
  });

  it('6. Shipment creation preserves Zero Cross-Domain Mutation Invariant against real database', async () => {
    const orderNumber = 'TEST-ORD-CONCUR-06';
    const [order] = await primaryClient`
      INSERT INTO orders (order_number, user_id, branch_id, status, payment_status, subtotal_amount, total_amount)
      VALUES (${orderNumber}, ${adminCtx.userId}, ${BRANCH_KHARACH}, 'Packed', 'Paid', '450.00', '450.00')
      RETURNING id
    `;

    await primaryClient`
      INSERT INTO order_items (order_id, product_id, quantity, unit_mrp, unit_price, total_price, title_snapshot, isbn_snapshot, sku_snapshot)
      VALUES (${order.id}, ${PROD_MATH}, 2, '450.00', '450.00', '900.00', 'Math 10', '978000000001', 'SKU-M10')
    `;

    await primaryClient`
      UPDATE inventory
      SET reserved_quantity = 2
      WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;

    // Create shipment via shipmentsService
    const shipment = await shipmentsService.createShipment({
      orderId: order.id,
      carrier: 'Blue Dart Staging',
      trackingNumber: 'TRK-STAGE-001',
      destinationAddress: 'Kharach, Bharuch, Gujarat',
    }, adminCtx);

    assert.ok(shipment.id);

    // Verify Order status is UNCHANGED ('Packed')
    const [orderAfter] = await primaryClient`SELECT status FROM orders WHERE id = ${order.id}`;
    assert.strictEqual(orderAfter.status, 'Packed', 'Shipment creation must not mutate order status');

    // Verify Inventory is UNCHANGED
    const [stockAfter] = await primaryClient`
      SELECT quantity_on_hand, reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;
    assert.strictEqual(stockAfter.quantity_on_hand, 20);
    assert.strictEqual(stockAfter.reserved_quantity, 2);
  });

  // --------------------------------------------------------------------------
  // Prompt 3 — reservation at order time, against real PostgreSQL row locks
  // --------------------------------------------------------------------------
  const orderTxInput = (orderNumber: string, items: Array<[string, number]>) => ({
    orderNumber,
    userId: adminCtx.userId,
    branchId: BRANCH_KHARACH,
    subtotalAmount: 450,
    discountAmount: 0,
    shippingFee: 0,
    taxAmount: 0,
    totalAmount: 450,
    shippingAddress: {
      recipientName: 'Staging Parent',
      recipientPhone: '9876543210',
      addressLine1: 'Campus Road',
      city: 'Kharach',
      state: 'Gujarat',
      pincode: '394115',
    },
    items: items.map(([productId, quantity]) => ({
      productId,
      quantity,
      unitMrp: 450,
      unitPrice: 450,
      discountPercent: 0,
      totalPrice: 450 * quantity,
      titleSnapshot: productId === PROD_MATH ? 'Real Test Math 10' : 'Real Test Science 10',
    })),
  });

  it('7. Two simultaneous orders competing for the last units: exactly one reserves, none oversold', async () => {
    // 20 on hand at Kharach; both orders want 12.
    const results = await Promise.allSettled([
      ordersRepository.createOrderTx(orderTxInput('TEST-ORD-RACE-A', [[PROD_MATH, 12]])),
      ordersRepository.createOrderTx(orderTxInput('TEST-ORD-RACE-B', [[PROD_MATH, 12]])),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.strictEqual(fulfilled.length, 1, 'exactly one order must succeed');
    assert.strictEqual(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof BusinessRuleError);
    assert.match(rejected[0].reason.message, /Insufficient available stock/);

    const [stock] = await primaryClient`
      SELECT quantity_on_hand, reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;
    assert.strictEqual(stock.quantity_on_hand, 20);
    assert.strictEqual(stock.reserved_quantity, 12);

    const created = await primaryClient`SELECT inventory_reserved FROM orders WHERE order_number LIKE 'TEST-ORD-RACE-%'`;
    assert.strictEqual(created.length, 1, 'the losing order must not exist');
    assert.strictEqual(created[0].inventory_reserved, true);
  });

  it('8. Partial reservation failure rolls back the order, its items and every reservation', async () => {
    // Math 5 is available (20); Science 16 is not (15).
    await assert.rejects(
      ordersRepository.createOrderTx(orderTxInput('TEST-ORD-PARTIAL', [[PROD_MATH, 5], [PROD_SCI, 16]])),
      BusinessRuleError
    );

    const orders = await primaryClient`SELECT id FROM orders WHERE order_number = 'TEST-ORD-PARTIAL'`;
    assert.strictEqual(orders.length, 0);
    const reserved = await primaryClient`
      SELECT product_id, reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_KHARACH} ORDER BY product_id
    `;
    for (const row of reserved) {
      assert.strictEqual(row.reserved_quantity, 0, `reservation for ${row.product_id} must be rolled back`);
    }
  });

  it('9. Inventory adjustment racing a reservation can never leave reserved > on hand', async () => {
    // 20 on hand. Concurrently: an order reserves 15 and an adjustment removes 10.
    const results = await Promise.allSettled([
      ordersRepository.createOrderTx(orderTxInput('TEST-ORD-ADJ', [[PROD_MATH, 15]])),
      inventoryService.adjustStock(
        { branchId: BRANCH_KHARACH, productId: PROD_MATH, quantityDelta: -10, movementType: 'Damaged/Scrap', referenceType: 'MANUAL', referenceId: 'TEST-ORD-ADJ-SCRAP' },
        adminCtx
      ),
    ]);
    assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 1, 'only one of the two can win');

    const [stock] = await primaryClient`
      SELECT quantity_on_hand, reserved_quantity FROM inventory WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}
    `;
    assert.ok(stock.reserved_quantity <= stock.quantity_on_hand, 'reserved must never exceed on-hand');
    assert.ok(stock.quantity_on_hand >= 0);
  });

  it('10. Database CHECK constraints reject negative stock and over-reservation', async () => {
    await assert.rejects(
      primaryClient`UPDATE inventory SET quantity_on_hand = -1 WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}`,
      /chk_inventory_on_hand_non_negative|chk_inventory_reserved_within_on_hand/
    );
    await assert.rejects(
      primaryClient`UPDATE inventory SET reserved_quantity = 21 WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}`,
      /chk_inventory_reserved_within_on_hand/
    );
    await assert.rejects(
      primaryClient`UPDATE inventory SET reserved_quantity = -1 WHERE branch_id = ${BRANCH_KHARACH} AND product_id = ${PROD_MATH}`,
      /chk_inventory_reserved_non_negative/
    );
  });
});
