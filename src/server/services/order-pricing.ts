import { AppError, BusinessRuleError } from '../errors';

/**
 * Server-authoritative order pricing.
 *
 * All arithmetic is done in integer paise (1 INR = 100 paise) so stored amounts never carry
 * floating-point drift: every line total is exactly unit price × quantity, and the order total is
 * exactly the sum of its parts. Prices come only from the database product row, never the client.
 *
 * Shipping and tax have NO built-in rates. They apply only when configured (see `getPricingConfig`);
 * when unconfigured the amount is 0 and the quote says so (`configured: false`).
 */

export interface PricingProduct {
  id: string;
  title: string;
  mrp: string;
  sellingPrice: string;
  bulkDiscountPercent?: string | null;
  bulkThreshold?: number | null;
}

export interface ShippingConfig {
  /** Flat fee per order, in paise. */
  flatFeePaise: number;
  /** Orders whose discounted item total reaches this amount ship free. Omitted = never free. */
  freeShippingMinPaise?: number;
}

export interface TaxConfig {
  /** Rate in basis points (18% = 1800). */
  rateBasisPoints: number;
  /** true: catalogue prices already include tax (tax is shown, not added). false: tax is added on top. */
  pricesIncludeTax: boolean;
}

export interface PricingConfig {
  shipping: ShippingConfig | null;
  tax: TaxConfig | null;
}

export interface PricedLine {
  productId: string;
  quantity: number;
  unitMrpPaise: number;
  unitPricePaise: number;
  /** Bulk discount percent applied to the selling price (0 when the threshold is not met). */
  bulkDiscountBasisPoints: number;
  lineTotalPaise: number;
  productDiscountPaise: number;
  bulkDiscountPaise: number;
}

export interface OrderPricing {
  lines: PricedLine[];
  /** Sum of MRP × quantity. */
  subtotalPaise: number;
  /** MRP → selling-price discounts. */
  productDiscountPaise: number;
  /** Bulk (quantity) discounts. */
  bulkDiscountPaise: number;
  /** productDiscount + bulkDiscount (what is stored as orders.discount_amount). */
  discountPaise: number;
  /** Sum of line totals (subtotal − discount). */
  itemsTotalPaise: number;
  shippingPaise: number;
  shippingConfigured: boolean;
  taxPaise: number;
  taxConfigured: boolean;
  taxIncludedInPrices: boolean;
  totalPaise: number;
}

/** Upper bound of numeric(12,2) columns (orders.total_amount). */
const MAX_ORDER_PAISE = 999_999_999_999;

const AMOUNT = /^\d+(\.\d{1,2})?$/;

/** Parses a decimal string ("160", "160.5", "160.50") into paise without floating point. */
export function toPaise(value: string): number | null {
  const v = String(value ?? '').trim();
  if (!AMOUNT.test(v)) return null;
  const [rupees, frac = ''] = v.split('.');
  const paise = Number(rupees) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(paise) ? paise : null;
}

/** Parses a percentage ("10", "12.5", "18.00") into basis points. */
export function toBasisPoints(value: string): number | null {
  return toPaise(value); // same two-decimal grammar: 12.50% = 1250 bp
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

export function formatPaise(paise: number): string {
  return (paise / 100).toFixed(2);
}

/** a × bp / 10000, rounded half-up (all operands non-negative integers). */
function applyBasisPoints(amountPaise: number, basisPoints: number): number {
  return Math.floor((amountPaise * basisPoints + 5000) / 10000);
}

export function calculateOrderPricing(
  lines: Array<{ product: PricingProduct; quantity: number }>,
  config: PricingConfig
): OrderPricing {
  const priced: PricedLine[] = lines.map(({ product, quantity }) => {
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new BusinessRuleError(`Invalid quantity for "${product.title}"`);
    }
    const mrp = toPaise(product.mrp);
    const selling = toPaise(product.sellingPrice);
    if (mrp === null || selling === null || mrp <= 0 || selling <= 0 || selling > mrp) {
      throw new BusinessRuleError(`Product "${product.title}" has invalid pricing and cannot be ordered`);
    }

    const threshold = product.bulkThreshold ?? 0;
    const bulkBp = toBasisPoints(product.bulkDiscountPercent || '0');
    if (bulkBp === null || bulkBp >= 10000) {
      throw new BusinessRuleError(`Product "${product.title}" has an invalid bulk discount and cannot be ordered`);
    }
    const appliedBp = threshold > 0 && bulkBp > 0 && quantity >= threshold ? bulkBp : 0;

    const unitPrice = selling - applyBasisPoints(selling, appliedBp);
    return {
      productId: product.id,
      quantity,
      unitMrpPaise: mrp,
      unitPricePaise: unitPrice,
      bulkDiscountBasisPoints: appliedBp,
      lineTotalPaise: unitPrice * quantity,
      productDiscountPaise: (mrp - selling) * quantity,
      bulkDiscountPaise: (selling - unitPrice) * quantity,
    };
  });

  const sum = (f: (l: PricedLine) => number) => priced.reduce((acc, l) => acc + f(l), 0);
  const subtotal = sum((l) => l.unitMrpPaise * l.quantity);
  const productDiscount = sum((l) => l.productDiscountPaise);
  const bulkDiscount = sum((l) => l.bulkDiscountPaise);
  const itemsTotal = sum((l) => l.lineTotalPaise);

  let shipping = 0;
  if (config.shipping) {
    const { flatFeePaise, freeShippingMinPaise } = config.shipping;
    shipping = freeShippingMinPaise !== undefined && itemsTotal >= freeShippingMinPaise ? 0 : flatFeePaise;
  }

  // ponytail: tax base is the discounted item total only (shipping untaxed) — confirm with the tax policy.
  let tax = 0;
  if (config.tax) {
    const { rateBasisPoints, pricesIncludeTax } = config.tax;
    tax = pricesIncludeTax
      ? itemsTotal - Math.floor((itemsTotal * 10000 + (10000 + rateBasisPoints) / 2) / (10000 + rateBasisPoints))
      : applyBasisPoints(itemsTotal, rateBasisPoints);
  }
  const taxIncluded = config.tax?.pricesIncludeTax ?? false;

  const total = itemsTotal + shipping + (taxIncluded ? 0 : tax);
  if (!Number.isSafeInteger(total) || total > MAX_ORDER_PAISE) {
    throw new BusinessRuleError('Order total exceeds the maximum allowed amount. Please reduce quantities.');
  }

  return {
    lines: priced,
    subtotalPaise: subtotal,
    productDiscountPaise: productDiscount,
    bulkDiscountPaise: bulkDiscount,
    discountPaise: productDiscount + bulkDiscount,
    itemsTotalPaise: itemsTotal,
    shippingPaise: shipping,
    shippingConfigured: config.shipping !== null,
    taxPaise: tax,
    taxConfigured: config.tax !== null,
    taxIncludedInPrices: taxIncluded,
    totalPaise: total,
  };
}

function configError(message: string): AppError {
  return new AppError(`Order pricing is misconfigured: ${message}`, 503, 'PRICING_CONFIG_INVALID');
}

/**
 * Reads shipping/tax rules from the environment. Unset = not configured (amount 0, reported as such).
 * Invalid values fail closed (no orders are priced with a broken configuration).
 *
 *   ORDER_SHIPPING_FLAT_FEE             flat fee per order in INR, e.g. "50" or "49.99"
 *   ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL optional; item total (after discounts) at which shipping is free
 *   ORDER_TAX_RATE_PERCENT              e.g. "5" or "12.5"
 *   ORDER_PRICES_INCLUDE_TAX            "true" | "false" — required when a tax rate is set
 */
export function getPricingConfig(env: Record<string, string | undefined> = process.env): PricingConfig {
  const read = (key: string) => {
    const v = env[key]?.trim();
    return v ? v : undefined;
  };

  let shipping: ShippingConfig | null = null;
  const fee = read('ORDER_SHIPPING_FLAT_FEE');
  const freeMin = read('ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL');
  if (fee !== undefined) {
    const flatFeePaise = toPaise(fee);
    if (flatFeePaise === null) throw configError('ORDER_SHIPPING_FLAT_FEE must be a non-negative amount with at most 2 decimals');
    shipping = { flatFeePaise };
    if (freeMin !== undefined) {
      const freeShippingMinPaise = toPaise(freeMin);
      if (freeShippingMinPaise === null) throw configError('ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL must be a non-negative amount');
      shipping.freeShippingMinPaise = freeShippingMinPaise;
    }
  } else if (freeMin !== undefined) {
    throw configError('ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL is set but ORDER_SHIPPING_FLAT_FEE is not');
  }

  let tax: TaxConfig | null = null;
  const rate = read('ORDER_TAX_RATE_PERCENT');
  const inclusive = read('ORDER_PRICES_INCLUDE_TAX');
  if (rate !== undefined) {
    const rateBasisPoints = toBasisPoints(rate);
    if (rateBasisPoints === null || rateBasisPoints > 10000) {
      throw configError('ORDER_TAX_RATE_PERCENT must be between 0 and 100 with at most 2 decimals');
    }
    if (inclusive !== 'true' && inclusive !== 'false') {
      throw configError('ORDER_PRICES_INCLUDE_TAX must be "true" or "false" when ORDER_TAX_RATE_PERCENT is set');
    }
    tax = { rateBasisPoints, pricesIncludeTax: inclusive === 'true' };
  } else if (inclusive !== undefined) {
    throw configError('ORDER_PRICES_INCLUDE_TAX is set but ORDER_TAX_RATE_PERCENT is not');
  }

  return { shipping, tax };
}
