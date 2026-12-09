# Order Pricing

All order amounts are calculated on the server by `src/server/services/order-pricing.ts`, from the
product rows in the database. The client sends only product IDs and quantities; any prices or
totals it sends are ignored. Checkout shows the same calculation via `POST /api/orders/quote`.

## Calculation (integer paise, no floating point)

| Amount | Rule | Stored as |
| --- | --- | --- |
| Subtotal | MRP × quantity | `orders.subtotal_amount` |
| Product discount | (MRP − selling price) × quantity | part of `orders.discount_amount` |
| Bulk discount | selling price × bulk % (rounded half-up per unit) when quantity ≥ product bulk threshold | part of `orders.discount_amount`; % in `order_items.discount_percent` |
| Line total | unit price × quantity (exact) | `order_items.total_price` |
| Shipping | configured flat fee, free at/above the configured item total; 0 when not configured | `orders.shipping_fee` |
| Tax | configured rate on the discounted item total; 0 when not configured | `orders.tax_amount` |
| Total | item total + shipping + tax (tax not added when prices include tax) | `orders.total_amount` |

Repeated lines for the same product are merged before pricing. Orders are rejected when a product
is missing, unavailable, not publicly visible, or has invalid pricing (selling price ≤ 0 or above
MRP, bulk discount ≥ 100%), or when the total exceeds the column limit.

## Configuration (server environment, all optional)

| Variable | Meaning |
| --- | --- |
| `ORDER_SHIPPING_FLAT_FEE` | Flat shipping fee per order (INR) |
| `ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL` | Item total (after discounts) at which shipping is free |
| `ORDER_TAX_RATE_PERCENT` | Tax rate, e.g. `5` |
| `ORDER_PRICES_INCLUDE_TAX` | `true` / `false`, required with a tax rate |

Unset = not configured (amount 0, reported as `shippingConfigured` / `taxConfigured: false`).
Invalid values fail closed: orders and quotes return HTTP 503 `PRICING_CONFIG_INVALID`.

## Open business decisions

- **Shipping policy** — no rates, free-delivery threshold or regional rules exist in the project.
  Only a flat fee + free threshold is supported; regional/weight-based rates need a defined policy.
- **Tax policy** — no rate is defined. Needs confirmation of whether tax applies to these products,
  the rate(s), whether catalogue prices include it, and whether shipping is taxable (currently it is
  not taxed). A single rate for the whole order is supported; per-product rates (HSN) are not.
- **Duplicate order submission** — prices cannot be changed by repeating a request, but a repeated
  POST still creates a second order (no idempotency key yet).
