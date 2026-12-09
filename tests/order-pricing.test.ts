import './setup';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  calculateOrderPricing,
  getPricingConfig,
  toPaise,
  PricingConfig,
  PricingProduct,
} from '../src/server/services/order-pricing';
import { ordersService } from '../src/server/services/orders.service';
import { ordersRepository, CreateOrderTxInput } from '../src/server/repositories/orders.repository';
import { productsRepository } from '../src/server/repositories/products.repository';
import { AppError, BusinessRuleError, NotFoundError } from '../src/server/errors';
import { POST as quoteRoute } from '../src/app/api/orders/quote/route';

/** Prompt 5 — server-authoritative order pricing (subtotal, discounts, shipping, tax, total). */

const NONE: PricingConfig = { shipping: null, tax: null };
const product = (over: Partial<PricingProduct> = {}): PricingProduct => ({
  id: 'p1',
  title: 'Mathematics Class 10',
  mrp: '160.00',
  sellingPrice: '152.00',
  bulkDiscountPercent: '0',
  bulkThreshold: 0,
  ...over,
});

describe('Prompt 5: order pricing', () => {
  describe('money parsing', () => {
    it('parses amounts into exact paise and rejects anything else', () => {
      assert.equal(toPaise('160'), 16000);
      assert.equal(toPaise('0.1'), 10);
      assert.equal(toPaise('99.99'), 9999);
      for (const bad of ['-1', '1.234', 'abc', '', '1e3', 'NaN', '₹10']) assert.equal(toPaise(bad), null, bad);
    });
  });

  describe('calculation', () => {
    it('computes subtotal at MRP, product discount, bulk discount and total', () => {
      const p = calculateOrderPricing(
        [{ product: product({ bulkDiscountPercent: '10', bulkThreshold: 50 }), quantity: 50 }],
        NONE
      );
      assert.equal(p.subtotalPaise, 160_00 * 50);
      assert.equal(p.productDiscountPaise, 8_00 * 50);
      assert.equal(p.lines[0].unitPricePaise, 136_80); // 152 − 10%
      assert.equal(p.bulkDiscountPaise, 15_20 * 50);
      assert.equal(p.discountPaise, p.productDiscountPaise + p.bulkDiscountPaise);
      assert.equal(p.totalPaise, 136_80 * 50);
      assert.equal(p.subtotalPaise - p.discountPaise, p.itemsTotalPaise);
    });

    it('applies bulk discount only at or above the threshold', () => {
      const cfg = { bulkDiscountPercent: '10', bulkThreshold: 50 };
      assert.equal(calculateOrderPricing([{ product: product(cfg), quantity: 49 }], NONE).bulkDiscountPaise, 0);
      assert.ok(calculateOrderPricing([{ product: product(cfg), quantity: 50 }], NONE).bulkDiscountPaise > 0);
    });

    it('rounds per unit (half-up) so stored unit × quantity always equals the line total', () => {
      // 99.99 × (1 − 15%) = 84.9915 → 84.99; the float code stored 84.99 but totalled 849.915.
      const p = calculateOrderPricing(
        [{ product: product({ mrp: '120.00', sellingPrice: '99.99', bulkDiscountPercent: '15', bulkThreshold: 10 }), quantity: 10 }],
        NONE
      );
      assert.equal(p.lines[0].unitPricePaise, 84_99);
      assert.equal(p.lines[0].lineTotalPaise, 849_90);
      assert.equal(p.totalPaise, 849_90);

      // 0.1 + 0.2 style drift cannot occur: many small lines sum exactly.
      const many = calculateOrderPricing(
        Array.from({ length: 30 }, (_, i) => ({ product: product({ id: `p${i}`, mrp: '0.10', sellingPrice: '0.10' }), quantity: 3 })),
        NONE
      );
      assert.equal(many.totalPaise, 9_00);
    });

    it('rejects invalid amounts and quantities', () => {
      const bad: Array<Partial<PricingProduct>> = [
        { sellingPrice: '200.00' }, // above MRP
        { sellingPrice: '0.00' },
        { mrp: '-5' },
        { sellingPrice: 'abc' },
        { bulkDiscountPercent: '100' },
        { bulkDiscountPercent: '-10', bulkThreshold: 1 },
      ];
      for (const over of bad) {
        assert.throws(() => calculateOrderPricing([{ product: product(over), quantity: 1 }], NONE), BusinessRuleError, JSON.stringify(over));
      }
      assert.throws(() => calculateOrderPricing([{ product: product(), quantity: 0 }], NONE), BusinessRuleError);
      assert.throws(() => calculateOrderPricing([{ product: product(), quantity: 1.5 }], NONE), BusinessRuleError);
    });

    it('rejects totals beyond what the orders table can store', () => {
      assert.throws(
        () => calculateOrderPricing([{ product: product({ mrp: '99999999.99', sellingPrice: '99999999.99' }), quantity: 100_000 }], NONE),
        /exceeds the maximum/
      );
    });
  });

  describe('shipping and tax', () => {
    const lines = [{ product: product(), quantity: 2 }]; // items total 304.00

    it('missing configuration charges nothing and reports it as not configured', () => {
      const p = calculateOrderPricing(lines, NONE);
      assert.equal(p.shippingPaise, 0);
      assert.equal(p.taxPaise, 0);
      assert.equal(p.shippingConfigured, false);
      assert.equal(p.taxConfigured, false);
      assert.equal(p.totalPaise, 304_00);
    });

    it('flat shipping fee with optional free-shipping threshold on the discounted item total', () => {
      assert.equal(calculateOrderPricing(lines, { shipping: { flatFeePaise: 50_00 }, tax: null }).totalPaise, 354_00);
      const free = { shipping: { flatFeePaise: 50_00, freeShippingMinPaise: 304_00 }, tax: null };
      assert.equal(calculateOrderPricing(lines, free).shippingPaise, 0);
      const notYet = { shipping: { flatFeePaise: 50_00, freeShippingMinPaise: 304_01 }, tax: null };
      assert.equal(calculateOrderPricing(lines, notYet).shippingPaise, 50_00);
    });

    it('tax added on top (exclusive prices)', () => {
      const p = calculateOrderPricing(lines, { shipping: null, tax: { rateBasisPoints: 500, pricesIncludeTax: false } });
      assert.equal(p.taxPaise, 15_20);
      assert.equal(p.totalPaise, 319_20);
    });

    it('tax extracted from tax-inclusive prices is reported but not added', () => {
      const p = calculateOrderPricing(lines, { shipping: null, tax: { rateBasisPoints: 1200, pricesIncludeTax: true } });
      // 304 / 1.12 = 271.43 net → 32.57 tax
      assert.equal(p.taxPaise, 32_57);
      assert.equal(p.totalPaise, 304_00);
      assert.equal(p.taxIncludedInPrices, true);
    });
  });

  describe('configuration', () => {
    it('no variables → nothing configured', () => {
      assert.deepEqual(getPricingConfig({}), { shipping: null, tax: null });
    });

    it('parses valid configuration', () => {
      assert.deepEqual(
        getPricingConfig({
          ORDER_SHIPPING_FLAT_FEE: '49.50',
          ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL: '1000',
          ORDER_TAX_RATE_PERCENT: '12.5',
          ORDER_PRICES_INCLUDE_TAX: 'false',
        }),
        { shipping: { flatFeePaise: 49_50, freeShippingMinPaise: 1000_00 }, tax: { rateBasisPoints: 1250, pricesIncludeTax: false } }
      );
    });

    it('fails closed on invalid or incomplete configuration', () => {
      const invalid: Array<Record<string, string>> = [
        { ORDER_SHIPPING_FLAT_FEE: '-10' },
        { ORDER_SHIPPING_FLAT_FEE: 'fifty' },
        { ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL: '500' },
        { ORDER_TAX_RATE_PERCENT: '18' }, // inclusive/exclusive not decided
        { ORDER_TAX_RATE_PERCENT: '150', ORDER_PRICES_INCLUDE_TAX: 'false' },
        { ORDER_TAX_RATE_PERCENT: '5', ORDER_PRICES_INCLUDE_TAX: 'yes' },
        { ORDER_PRICES_INCLUDE_TAX: 'true' },
      ];
      for (const env of invalid) {
        assert.throws(() => getPricingConfig(env), (e: unknown) => e instanceof AppError && e.statusCode === 503, JSON.stringify(env));
      }
    });
  });

  describe('orders service & quote route', () => {
    const origFind = productsRepository.findById;
    const origCreate = ordersRepository.createOrderTx;
    const savedEnv = { ...process.env };
    afterEach(() => {
      productsRepository.findById = origFind;
      ordersRepository.createOrderTx = origCreate;
      for (const k of ['ORDER_SHIPPING_FLAT_FEE', 'ORDER_TAX_RATE_PERCENT', 'ORDER_PRICES_INCLUDE_TAX']) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    });

    const PID = 'a1111111-1111-4111-8111-111111111111';
    const dbProduct = (over: Record<string, unknown> = {}) => ({
      id: PID,
      title: 'Mathematics Class 10',
      isbn: '978-81-7450-482-1',
      sku: 'MTH-10',
      publisher: 'NCERT',
      mrp: '99.99',
      sellingPrice: '99.99',
      bulkThreshold: 10,
      bulkDiscountPercent: '15',
      status: 'in_stock',
      isAbpsApproved: true,
      categoryIsActive: true,
      ...over,
    });
    const orderInput = (items: Array<{ productId: string; quantity: number }>) => ({
      userId: 'c1111111-1111-4111-8111-111111111111',
      items,
      paymentMethod: 'Manual Payment' as const,
      shippingAddress: { recipientName: 'A', recipientPhone: '9876543210', addressLine1: 'X', city: 'C', state: 'S', pincode: '500001' },
    });

    it('stores exactly the server-calculated amounts, merges repeated lines, applies configured shipping', async () => {
      process.env.ORDER_SHIPPING_FLAT_FEE = '40';
      productsRepository.findById = (async () => dbProduct()) as never;
      let captured: CreateOrderTxInput | null = null;
      ordersRepository.createOrderTx = (async (input: CreateOrderTxInput) => {
        captured = input;
        return { id: 'o1' };
      }) as never;

      // 6 + 4 copies of the same book: merged to 10, which meets the bulk threshold.
      await ordersService.createOrder(orderInput([{ productId: PID, quantity: 6 }, { productId: PID, quantity: 4 }]));
      const tx = captured as unknown as CreateOrderTxInput;
      assert.equal(tx.items.length, 1);
      assert.equal(tx.items[0].quantity, 10);
      assert.equal(tx.items[0].unitPrice.toFixed(2), '84.99');
      assert.equal(tx.items[0].totalPrice.toFixed(2), '849.90');
      assert.equal(tx.shippingFee.toFixed(2), '40.00');
      assert.equal(tx.totalAmount.toFixed(2), '889.90');
      assert.equal((tx.subtotalAmount - tx.discountAmount + tx.shippingFee + tx.taxAmount).toFixed(2), '889.90');

      const quote = await ordersService.quoteOrder([{ productId: PID, quantity: 10 }]);
      assert.equal(quote.total, '889.90', 'checkout quote matches the stored order');
      assert.equal(quote.shippingConfigured, true);
      assert.equal(quote.taxConfigured, false);
    });

    it('rejects unavailable, hidden, missing or invalidly priced products', async () => {
      const cases: Array<[Record<string, unknown> | null, RegExp | typeof NotFoundError]> = [
        [{ status: 'out_of_stock' }, /currently unavailable/],
        [{ isAbpsApproved: false }, /not available for purchase/],
        [{ sellingPrice: '120.00' }, /invalid pricing/],
        [null, NotFoundError],
      ];
      for (const [over, expected] of cases) {
        productsRepository.findById = (async () => (over === null ? null : dbProduct(over))) as never;
        await assert.rejects(ordersService.quoteOrder([{ productId: PID, quantity: 1 }]), expected as never);
        await assert.rejects(ordersService.createOrder(orderInput([{ productId: PID, quantity: 1 }])), expected as never);
      }
    });

    it('a broken pricing configuration blocks orders instead of guessing', async () => {
      process.env.ORDER_TAX_RATE_PERCENT = '18'; // inclusive/exclusive not set
      productsRepository.findById = (async () => dbProduct()) as never;
      let created = false;
      ordersRepository.createOrderTx = (async () => {
        created = true;
        return {};
      }) as never;
      await assert.rejects(ordersService.createOrder(orderInput([{ productId: PID, quantity: 1 }])), /misconfigured/);
      assert.equal(created, false);
    });

    it('quote route requires authentication, ignores client prices and returns the server summary', async () => {
      productsRepository.findById = (async () => dbProduct()) as never;
      const req = (headers: Record<string, string>) =>
        new NextRequest('https://x.test/api/orders/quote', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ items: [{ productId: PID, quantity: 1, unitPrice: 1 }], total: '1.00' }),
        });
      assert.equal((await quoteRoute(req({}))).status, 401);
      const res = await quoteRoute(req({ 'x-user-id': 'c1', 'x-user-role': 'customer', 'x-user-email': 'c@test.local' }));
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.data.total, '99.99');
    });
  });
});
