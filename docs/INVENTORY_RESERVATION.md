# Inventory Reservation Lifecycle & Migration 0004

## Lifecycle

| Event | Stock effect | Where |
| --- | --- | --- |
| Order placed with a branch (Pending) | `reserved_quantity += qty` (same transaction as the order insert) | `ordersRepository.createOrderTx` |
| Order placed without a branch (independent delivery) | none | — |
| Dispatch branch assigned / reassigned | reserve at destination, then release at the previous branch (if held) | `assignFulfillmentBranchTx` |
| Confirmed / Processing / Packed | none if already reserved; reserves if the order holds no reservation (legacy orders) | `updateStatus` |
| Shipped | `quantity_on_hand -= qty`, consumes the order's reservation, one `Outward (Order)` movement | `updateStatus` → `deductDispatchedStockWithTx` |
| Cancelled while reserved | `reserved_quantity -= qty`, exactly once | `updateStatus` |
| Cancelled after Shipped / Out for Delivery | none (no automatic restock — unchanged existing policy) | — |

`orders.inventory_reserved` records whether an order currently holds a reservation, so every
reserve / release / deduct happens exactly once regardless of repeated or concurrent requests.
Available stock is always `quantity_on_hand - reserved_quantity`. Inventory rows are locked
`FOR UPDATE` in product-ID order; any shortfall rolls back the whole transaction.

Manual stock adjustments cannot reduce `quantity_on_hand` below `reserved_quantity`.
Reservations are not written to `inventory_movements` (that ledger records physical stock only).

## Migration `drizzle/migrations/0004_rare_sharon_carter.sql`

1. Adds `orders.inventory_reserved boolean NOT NULL DEFAULT false`.
2. Backfills `true` for orders in `Confirmed`, `Processing`, `Packed` with a branch (these already
   hold a reservation under the previous lifecycle). Existing `Pending` orders hold none; they
   reserve when confirmed.
3. Adds CHECK constraints on `inventory`: `quantity_on_hand >= 0`, `reserved_quantity >= 0`,
   `reserved_quantity <= quantity_on_hand`.

### Pre-flight (run read-only against the target database first)

```sql
SELECT id, branch_id, product_id, quantity_on_hand, reserved_quantity
FROM inventory
WHERE quantity_on_hand < 0 OR reserved_quantity < 0 OR reserved_quantity > quantity_on_hand;
```

If any rows are returned the constraint step will fail (the whole migration is rejected, nothing
is changed). Correct those rows through an audited stock adjustment before migrating.

### Deployment procedure

1. Take a database backup / snapshot.
2. Run the pre-flight query above on staging, then production.
3. Apply with `npm run db:migrate` (drizzle migrator) — staging first, then production.
   Never use `drizzle-kit push`; never reset or truncate.
4. Deploy the application build that contains this change **after** the migration (the code
   reads and writes `inventory_reserved`).
5. Verify: `SELECT status, inventory_reserved, count(*) FROM orders GROUP BY 1, 2;`

Local verification was done against the isolated Docker test database (`abps_books_test`) via
`scripts/migrate-test-database.ts`, followed by `tests/postgres-concurrency.integration.test.ts`.

## Open business decisions

- **Pending reservations never expire.** An unpaid/abandoned Pending order holds stock until staff
  cancel it. Payment failure/expiry does not cancel orders (payment code was not changed).
  An expiry job or payment-driven cancellation needs a policy decision and payment-code approval.
- **Cancelling after dispatch does not restock.** Returned goods should be booked with a
  `Branch Return` stock adjustment.
