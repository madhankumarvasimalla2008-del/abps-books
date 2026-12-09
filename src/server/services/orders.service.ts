import { isPubliclyVisibleProduct } from './catalog-visibility';
import { ordersRepository, CreateOrderTxInput } from '../repositories/orders.repository';
import { productsRepository } from '../repositories/products.repository';
import { branchesRepository } from '../repositories/branches.repository';
import { inventoryService } from './inventory.service';
import { CreateOrderInput, OrderFilterInput, UpdateOrderStatusInput } from '../validation/orders';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../errors';
import { AuthContext } from '../auth/types';
import { assertBranchAccess, resolveBranchScope } from '../auth/guard';
import { calculateOrderPricing, formatPaise, getPricingConfig, paiseToRupees } from './order-pricing';

export class OrdersService {
  async listOrders(filters: OrderFilterInput, ctx?: AuthContext) {
    if (ctx && ctx.role === 'customer') {
      filters.userId = ctx.userId;
    } else if (ctx) {
      filters.branchId = resolveBranchScope(ctx, filters.branchId, 'You do not have permission to view orders for this branch') ?? filters.branchId;
    }
    return await ordersRepository.findMany(filters);
  }

  async getOrderById(id: string, ctx?: AuthContext) {
    const order = await ordersRepository.findById(id);
    if (!order) {
      throw new NotFoundError('Order', id);
    }

    if (ctx && ctx.role === 'customer' && order.userId !== ctx.userId) {
      throw new ForbiddenError('You do not have permission to view this order');
    }

    if (ctx && ctx.role !== 'customer') {
      assertBranchAccess(ctx, order.branchId, 'You do not have permission to view orders for this branch');
    }

    return order;
  }

  /**
   * Loads each product from the database, rejects unavailable or non-public products, merges
   * repeated lines for the same product, and prices the order server-side. Client prices are never used.
   */
  private async priceItems(items: Array<{ productId: string; quantity: number }>) {
    const quantities = new Map<string, number>();
    for (const item of items) {
      quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
    }

    const products = new Map<string, NonNullable<Awaited<ReturnType<typeof productsRepository.findById>>>>();
    // Independent lookups run concurrently; validation below keeps cart order.
    const ids = [...quantities.keys()];
    const found = await Promise.all(ids.map((id) => productsRepository.findById(id)));
    for (const [index, productId] of ids.entries()) {
      const product = found[index];
      if (!product) {
        throw new NotFoundError('Product', productId);
      }
      if (product.status === 'discontinued' || product.status === 'out_of_stock') {
        throw new BusinessRuleError(
          `Product "${product.title}" is currently unavailable (${product.status.replace(/_/g, ' ')})`
        );
      }
      if (!isPubliclyVisibleProduct(product)) {
        throw new BusinessRuleError(`Product "${product.title}" is not available for purchase`);
      }
      products.set(productId, product);
    }

    const pricing = calculateOrderPricing(
      [...quantities].map(([productId, quantity]) => ({ product: products.get(productId)!, quantity })),
      getPricingConfig()
    );
    return { products, pricing };
  }

  /** Server-calculated order summary shown at checkout. Nothing is written. */
  async quoteOrder(items: Array<{ productId: string; quantity: number }>) {
    const { products, pricing } = await this.priceItems(items);
    return {
      currency: 'INR',
      items: pricing.lines.map((l) => ({
        productId: l.productId,
        title: products.get(l.productId)!.title,
        quantity: l.quantity,
        unitMrp: formatPaise(l.unitMrpPaise),
        unitPrice: formatPaise(l.unitPricePaise),
        bulkDiscountPercent: formatPaise(l.bulkDiscountBasisPoints),
        lineTotal: formatPaise(l.lineTotalPaise),
      })),
      subtotal: formatPaise(pricing.subtotalPaise),
      productDiscount: formatPaise(pricing.productDiscountPaise),
      bulkDiscount: formatPaise(pricing.bulkDiscountPaise),
      discount: formatPaise(pricing.discountPaise),
      shippingFee: formatPaise(pricing.shippingPaise),
      shippingConfigured: pricing.shippingConfigured,
      tax: formatPaise(pricing.taxPaise),
      taxConfigured: pricing.taxConfigured,
      taxIncludedInPrices: pricing.taxIncludedInPrices,
      total: formatPaise(pricing.totalPaise),
    };
  }

  async createOrder(input: CreateOrderInput, ctx?: AuthContext) {
    // Staff placing orders on a customer's behalf are limited to their own branch.
    if (ctx && ctx.role !== 'customer') {
      const scope = resolveBranchScope(ctx, input.branchId, 'You do not have permission to create orders for this branch');
      if (scope) input.branchId = scope;
    }

    if (input.branchId) {
      const branch = await branchesRepository.findById(input.branchId);
      if (!branch) {
        throw new NotFoundError('Branch', input.branchId);
      }
      if (branch.status !== 'active') {
        throw new BusinessRuleError(`Branch "${branch.name}" is not accepting orders`);
      }
    }

    const { products, pricing } = await this.priceItems(input.items);
    const preparedItems: CreateOrderTxInput['items'] = pricing.lines.map((line) => {
      const product = products.get(line.productId)!;
      return {
        productId: product.id,
        quantity: line.quantity,
        unitMrp: paiseToRupees(line.unitMrpPaise),
        unitPrice: paiseToRupees(line.unitPricePaise),
        discountPercent: line.bulkDiscountBasisPoints / 100,
        totalPrice: paiseToRupees(line.lineTotalPaise),
        titleSnapshot: product.title,
        isbnSnapshot: product.isbn,
        skuSnapshot: product.sku,
        publisherSnapshot: product.publisher,
      };
    });

    const subtotalAmount = paiseToRupees(pricing.subtotalPaise);
    const totalDiscountAmount = paiseToRupees(pricing.discountPaise);
    const shippingFee = paiseToRupees(pricing.shippingPaise);
    const taxAmount = paiseToRupees(pricing.taxPaise);
    const totalAmount = paiseToRupees(pricing.totalPaise);

    const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;

    const txInput: CreateOrderTxInput = {
      orderNumber,
      userId: input.userId,
      branchId: input.branchId || null,
      subtotalAmount,
      discountAmount: totalDiscountAmount,
      shippingFee,
      taxAmount,
      totalAmount,
      currency: 'INR',
      paymentMethod: input.paymentMethod,
      upiSubMethod: input.upiSubMethod,
      upiApp: input.upiApp,
      paymentReference: input.paymentReference,
      customerNotes: input.customerNotes,
      internalNotes: input.internalNotes,
      shippingAddress: input.shippingAddress,
      items: preparedItems,
    };

    const createdOrder = await ordersRepository.createOrderTx(txInput);

    return createdOrder;
  }

  async updateOrderStatus(orderId: string, input: UpdateOrderStatusInput, ctx?: AuthContext) {
    const order = await ordersRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError('Order', orderId);
    }

    if (ctx) {
      if (ctx.role === 'customer') {
        throw new ForbiddenError('Customers cannot update order status');
      }
      assertBranchAccess(ctx, order.branchId, 'You do not have permission to update orders for this branch');
    }

    // State machine check
    const currentStatus = order.status;
    const targetStatus = input.status;
    const targetBranchId = input.branchId || order.branchId;

    if (currentStatus === targetStatus && (!input.branchId || input.branchId === order.branchId)) {
      return order;
    }

    if (currentStatus === 'Cancelled') {
      throw new BusinessRuleError('Cannot update a cancelled order');
    }

    if (currentStatus === 'Delivered' && targetStatus !== 'Cancelled') {
      throw new BusinessRuleError('Delivered orders cannot be moved back to previous statuses');
    }

    // Business rule: Independent orders must be assigned a verified dispatch branch before confirmation or fulfillment
    const isMovingToConfirmedOrProcessing = targetStatus === 'Confirmed' || targetStatus === 'Processing' || targetStatus === 'Packed';
    if (!targetBranchId && (isMovingToConfirmedOrProcessing || targetStatus === 'Shipped')) {
      throw new BusinessRuleError('Independent orders must be assigned a verified dispatch branch before confirmation or fulfillment');
    }

    // If branchId is being newly assigned or changed, verify that branch exists
    if (input.branchId && input.branchId !== order.branchId) {
      if (ctx && ctx.role !== 'admin') {
        throw new ForbiddenError('Only central administrators can assign or reassign dispatch branches');
      }
      const branch = await branchesRepository.findById(input.branchId);
      if (!branch) {
        throw new NotFoundError('Branch', input.branchId);
      }
    }

    const updated = await ordersRepository.updateStatus(
      orderId,
      targetStatus,
      currentStatus,
      ctx?.userId || input.changedById,
      input.notes,
      input.branchId,
      ctx
    );

    return updated;
  }

  async assignFulfillmentBranch(orderId: string, branchId: string, ctx?: AuthContext) {
    if (ctx && ctx.role !== 'admin') {
      throw new ForbiddenError('Only central administrators can assign fulfillment branches');
    }

    const order = await ordersRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError('Order', orderId);
    }

    if (['Shipped', 'Out for Delivery', 'Delivered', 'Cancelled'].includes(order.status)) {
      throw new BusinessRuleError(`Cannot assign fulfillment branch to an order in status ${order.status}`);
    }

    const branch = await branchesRepository.findById(branchId);
    if (!branch) {
      throw new NotFoundError('Branch', branchId);
    }

    const updated = await ordersRepository.assignFulfillmentBranchTx(
      orderId,
      branchId,
      ctx?.userId,
      ctx
    );

    return updated;
  }

  async updateStatus(orderId: string, input: UpdateOrderStatusInput, ctx?: AuthContext) {
    return this.updateOrderStatus(orderId, input, ctx);
  }
}

export const ordersService = new OrdersService();
