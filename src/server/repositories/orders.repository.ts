import { and, desc, asc, eq, gte, lte, ilike, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import {
  orders,
  orderItems,
  orderShippingAddresses,
  orderStatusHistory,
  payments,
  products,
  branches,
  authUsers,
  inventory,
} from '@/db/schema';
import { OrderFilterInput } from '../validation/orders';
import { inventoryRepository } from './inventory.repository';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../errors';
import { AuthContext } from '../auth/types';

export type OrderStatus =
  | 'Pending'
  | 'Confirmed'
  | 'Processing'
  | 'Packed'
  | 'Shipped'
  | 'Out for Delivery'
  | 'Delivered'
  | 'Cancelled';

export const ALLOWED_STATUS_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  Pending: ['Confirmed', 'Processing', 'Packed', 'Cancelled'],
  Confirmed: ['Processing', 'Packed', 'Shipped', 'Cancelled'],
  Processing: ['Packed', 'Shipped', 'Cancelled'],
  Packed: ['Shipped', 'Cancelled'],
  Shipped: ['Out for Delivery', 'Delivered', 'Cancelled'],
  'Out for Delivery': ['Delivered', 'Cancelled'],
  Delivered: [],
  Cancelled: [],
};

export interface CreateOrderTxInput {
  orderNumber: string;
  userId: string;
  branchId?: string | null;
  subtotalAmount: number;
  discountAmount: number;
  shippingFee: number;
  taxAmount: number;
  totalAmount: number;
  currency?: string;
  paymentMethod?: 'UPI' | 'Card' | 'Net Banking' | 'Wallet' | 'Manual Payment';
  upiSubMethod?: 'intent' | 'qr' | 'collect';
  upiApp?: 'phonepe' | 'gpay' | 'bhim' | 'paytm' | 'other';
  paymentReference?: string;
  customerNotes?: string;
  internalNotes?: string;
  shippingAddress: {
    recipientName: string;
    recipientPhone: string;
    addressLine1: string;
    addressLine2?: string;
    landmark?: string;
    city: string;
    state: string;
    pincode: string;
  };
  items: Array<{
    productId: string;
    quantity: number;
    unitMrp: number;
    unitPrice: number;
    discountPercent: number;
    totalPrice: number;
    titleSnapshot: string;
    isbnSnapshot?: string;
    skuSnapshot?: string;
    publisherSnapshot?: string;
  }>;
}

export class OrdersRepository {
  async findMany(filters: OrderFilterInput) {
    const conditions = [];

    if (filters.userId) {
      conditions.push(eq(orders.userId, filters.userId));
    }
    if (filters.branchId) {
      conditions.push(eq(orders.branchId, filters.branchId));
    }
    if (filters.status) {
      conditions.push(eq(orders.status, filters.status));
    }
    if (filters.paymentStatus) {
      conditions.push(eq(orders.paymentStatus, filters.paymentStatus));
    }
    if (filters.fromDate) {
      conditions.push(gte(orders.createdAt, filters.fromDate));
    }
    if (filters.toDate) {
      conditions.push(lte(orders.createdAt, filters.toDate));
    }
    if (filters.search) {
      conditions.push(
        or(
          ilike(orders.orderNumber, `%${filters.search}%`),
          ilike(orders.paymentReference, `%${filters.search}%`)
        )
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalRes] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(whereClause);

    const total = totalRes?.count || 0;
    const page = filters.page || 1;
    const pageSize = filters.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const sortOrder = filters.sortOrder === 'asc' ? asc : desc;

    const data = await db
      .select({
        id: orders.id,
        orderNumber: orders.orderNumber,
        userId: orders.userId,
        customerName: authUsers.fullName,
        customerEmail: authUsers.email,
        branchId: orders.branchId,
        branchName: branches.name,
        branchCode: branches.code,
        status: orders.status,
        paymentStatus: orders.paymentStatus,
        paymentMethod: orders.paymentMethod,
        subtotalAmount: orders.subtotalAmount,
        discountAmount: orders.discountAmount,
        shippingFee: orders.shippingFee,
        taxAmount: orders.taxAmount,
        totalAmount: orders.totalAmount,
        currency: orders.currency,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
      })
      .from(orders)
      .innerJoin(authUsers, eq(orders.userId, authUsers.id))
      .leftJoin(branches, eq(orders.branchId, branches.id))
      .where(whereClause)
      .orderBy(sortOrder(orders.createdAt))
      .limit(pageSize)
      .offset(offset);

    return {
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize) || 1,
      },
    };
  }

  async findById(id: string) {
    const [order] = await db
      .select({
        id: orders.id,
        orderNumber: orders.orderNumber,
        userId: orders.userId,
        customerName: authUsers.fullName,
        customerEmail: authUsers.email,
        customerPhone: authUsers.phone,
        branchId: orders.branchId,
        branchName: branches.name,
        branchCode: branches.code,
        status: orders.status,
        paymentStatus: orders.paymentStatus,
        paymentMethod: orders.paymentMethod,
        upiSubMethod: orders.upiSubMethod,
        upiApp: orders.upiApp,
        paymentReference: orders.paymentReference,
        subtotalAmount: orders.subtotalAmount,
        discountAmount: orders.discountAmount,
        shippingFee: orders.shippingFee,
        taxAmount: orders.taxAmount,
        totalAmount: orders.totalAmount,
        currency: orders.currency,
        customerNotes: orders.customerNotes,
        internalNotes: orders.internalNotes,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
      })
      .from(orders)
      .innerJoin(authUsers, eq(orders.userId, authUsers.id))
      .leftJoin(branches, eq(orders.branchId, branches.id))
      .where(eq(orders.id, id))
      .limit(1);

    if (!order) return null;

    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, id));

    const [shippingAddress] = await db
      .select()
      .from(orderShippingAddresses)
      .where(eq(orderShippingAddresses.orderId, id))
      .limit(1);

    const statusHistory = await db
      .select({
        id: orderStatusHistory.id,
        previousStatus: orderStatusHistory.previousStatus,
        newStatus: orderStatusHistory.newStatus,
        notes: orderStatusHistory.notes,
        changedById: orderStatusHistory.changedById,
        changedByName: authUsers.fullName,
        createdAt: orderStatusHistory.createdAt,
      })
      .from(orderStatusHistory)
      .leftJoin(authUsers, eq(orderStatusHistory.changedById, authUsers.id))
      .where(eq(orderStatusHistory.orderId, id))
      .orderBy(desc(orderStatusHistory.createdAt));

    const paymentRecords = await db
      .select()
      .from(payments)
      .where(eq(payments.orderId, id))
      .orderBy(desc(payments.createdAt));

    return {
      ...order,
      items,
      shippingAddress: shippingAddress || null,
      statusHistory,
      payments: paymentRecords,
    };
  }

  async findByOrderNumber(orderNumber: string) {
    const [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1);
    return order || null;
  }

  async createOrderTx(input: CreateOrderTxInput) {
    return await db.transaction(async (tx) => {
      const [order] = await tx
        .insert(orders)
        .values({
          orderNumber: input.orderNumber,
          userId: input.userId,
          branchId: input.branchId || null,
          status: 'Pending',
          paymentStatus: 'Pending',
          paymentMethod: input.paymentMethod,
          upiSubMethod: input.upiSubMethod,
          upiApp: input.upiApp,
          paymentReference: input.paymentReference,
          subtotalAmount: input.subtotalAmount.toFixed(2),
          discountAmount: input.discountAmount.toFixed(2),
          shippingFee: input.shippingFee.toFixed(2),
          taxAmount: input.taxAmount.toFixed(2),
          totalAmount: input.totalAmount.toFixed(2),
          currency: input.currency || 'INR',
          customerNotes: input.customerNotes,
          internalNotes: input.internalNotes,
        })
        .returning();

      const itemInserts = input.items.map((item) => ({
        orderId: order.id,
        productId: item.productId,
        quantity: item.quantity,
        unitMrp: item.unitMrp.toFixed(2),
        unitPrice: item.unitPrice.toFixed(2),
        discountPercent: item.discountPercent.toFixed(2),
        totalPrice: item.totalPrice.toFixed(2),
        titleSnapshot: item.titleSnapshot,
        isbnSnapshot: item.isbnSnapshot,
        skuSnapshot: item.skuSnapshot,
        publisherSnapshot: item.publisherSnapshot,
      }));

      const createdItems = await tx.insert(orderItems).values(itemInserts).returning();

      const [createdAddress] = await tx
        .insert(orderShippingAddresses)
        .values({
          orderId: order.id,
          recipientName: input.shippingAddress.recipientName,
          recipientPhone: input.shippingAddress.recipientPhone,
          addressLine1: input.shippingAddress.addressLine1,
          addressLine2: input.shippingAddress.addressLine2,
          landmark: input.shippingAddress.landmark,
          city: input.shippingAddress.city,
          state: input.shippingAddress.state,
          pincode: input.shippingAddress.pincode,
        })
        .returning();

      await tx.insert(orderStatusHistory).values({
        orderId: order.id,
        previousStatus: null,
        newStatus: 'Pending',
        notes: 'Order placed by customer',
      });

      return {
        ...order,
        items: createdItems,
        shippingAddress: createdAddress,
      };
    });
  }

  async updateStatus(
    orderId: string,
    newStatus: OrderStatus,
    previousStatus?: OrderStatus,
    changedById?: string,
    notes?: string,
    newBranchId?: string | null,
    ctx?: AuthContext
  ) {
    return await db.transaction(async (tx) => {
      // 1. Lock the order row with SELECT ... FOR UPDATE before evaluating current status
      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, orderId))
        .for('update')
        .limit(1);

      if (!order) {
        throw new NotFoundError('Order', orderId);
      }

      // 2. Authorization checks under lock
      if (ctx) {
        if (ctx.role === 'customer') {
          throw new ForbiddenError('Customers cannot update order status');
        }
        if (
          (ctx.role === 'branch_admin' || ctx.role === 'warehouse') &&
          (!ctx.branchId || order.branchId !== ctx.branchId)
        ) {
          throw new ForbiddenError('You do not have permission to update orders for this branch');
        }
        if (newBranchId !== undefined && newBranchId !== order.branchId && ctx.role !== 'admin') {
          throw new ForbiddenError('Only central administrators can assign or reassign dispatch branches');
        }
      }

      // 3. Current status re-read under the lock
      const currentStatus = order.status as OrderStatus;
      const effectiveBranchId = newBranchId !== undefined ? newBranchId : order.branchId;

      // 4. Repeated request for already-achieved status is handled safely without duplicate inventory movements or history records
      if (currentStatus === newStatus && (newBranchId === undefined || newBranchId === order.branchId)) {
        return order;
      }

      // 5. Legal status transitions validated server-side
      if (currentStatus === 'Cancelled') {
        throw new BusinessRuleError('Cannot update a cancelled order');
      }

      if (currentStatus === 'Delivered') {
        throw new BusinessRuleError('Delivered orders cannot be moved back to previous statuses');
      }

      const allowedNext = ALLOWED_STATUS_TRANSITIONS[currentStatus];
      if (!allowedNext || !allowedNext.includes(newStatus)) {
        throw new BusinessRuleError(`Invalid status transition from ${currentStatus} to ${newStatus}`);
      }

      // 6. Branch validation if newly assigned
      if (newBranchId && newBranchId !== order.branchId) {
        const [branch] = await tx
          .select()
          .from(branches)
          .where(eq(branches.id, newBranchId))
          .limit(1);
        if (!branch) {
          throw new NotFoundError('Branch', newBranchId);
        }
      }

      // 7. Independent order check: Require verified real fulfillment branch before confirmation or fulfillment
      const isMovingToFulfillment = ['Confirmed', 'Processing', 'Packed', 'Shipped'].includes(newStatus);
      if (!effectiveBranchId && isMovingToFulfillment) {
        throw new BusinessRuleError('Independent orders must be assigned a verified dispatch branch before confirmation or fulfillment');
      }

      // 8. Order items for required inventory reservation, deduction, or release
      const items = await tx
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId));

      // 9. Atomic inventory operations
      // A. Reserve stock when moving from Pending to Confirmed/Processing/Packed
      const wasPending = currentStatus === 'Pending';
      const isConfirming = wasPending && ['Confirmed', 'Processing', 'Packed'].includes(newStatus);
      if (isConfirming && effectiveBranchId && items.length > 0) {
        await inventoryRepository.reserveStockWithTx(
          tx,
          effectiveBranchId,
          items.map((i) => ({ productId: i.productId, quantity: i.quantity }))
        );
      }

      // B. Deduct on-hand stock and release matching reservation on Shipped
      if (newStatus === 'Shipped' && effectiveBranchId && items.length > 0) {
        await inventoryRepository.deductDispatchedStockWithTx(
          tx,
          effectiveBranchId,
          items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
          order.orderNumber,
          changedById || ctx?.userId
        );
      }

      // C. Release stock reservation on Cancelled only if order had one
      const hadReservedStock = ['Confirmed', 'Processing', 'Packed'].includes(currentStatus);
      if (newStatus === 'Cancelled' && hadReservedStock && order.branchId && items.length > 0) {
        await inventoryRepository.releaseStockReservationWithTx(
          tx,
          order.branchId,
          items.map((i) => ({ productId: i.productId, quantity: i.quantity }))
        );
      }

      // 10. Order update
      const updateData: Record<string, unknown> = {
        status: newStatus,
        updatedAt: new Date().toISOString(),
      };
      if (newBranchId !== undefined) {
        updateData.branchId = newBranchId;
      }

      const [updated] = await tx
        .update(orders)
        .set(updateData)
        .where(eq(orders.id, orderId))
        .returning();

      if (!updated) return null;

      // 11. Status history insertion
      await tx.insert(orderStatusHistory).values({
        orderId,
        previousStatus: currentStatus,
        newStatus,
        changedById: changedById || ctx?.userId || null,
        notes: notes || null,
      });

      return updated;
    });
  }

  async assignFulfillmentBranchTx(
    orderId: string,
    branchId: string,
    changedById?: string,
    ctx?: AuthContext
  ) {
    return await db.transaction(async (tx) => {
      // 1. Lock the order row with SELECT ... FOR UPDATE before evaluating
      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, orderId))
        .for('update')
        .limit(1);

      if (!order) {
        throw new NotFoundError('Order', orderId);
      }

      // 2. Central-admin-only assignment
      if (ctx && ctx.role !== 'admin') {
        throw new ForbiddenError('Only central administrators can assign fulfillment branches');
      }

      // 3. Status validation
      if (['Shipped', 'Out for Delivery', 'Delivered', 'Cancelled'].includes(order.status)) {
        throw new BusinessRuleError(`Cannot assign fulfillment branch to an order in status ${order.status}`);
      }

      // 4. Repeated assignment / idempotency check
      if (order.branchId === branchId) {
        return order;
      }

      // 5. Validate destination branch exists
      const [destBranch] = await tx
        .select()
        .from(branches)
        .where(eq(branches.id, branchId))
        .limit(1);

      if (!destBranch) {
        throw new NotFoundError('Branch', branchId);
      }

      // 6. Fetch items
      const items = await tx
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId));

      const hadReservedStock = ['Confirmed', 'Processing', 'Packed'].includes(order.status);

      if (items.length > 0) {
        if (hadReservedStock) {
          // Reserve sufficient stock at destination BEFORE releasing original reservation, all within same tx
          await inventoryRepository.reserveStockWithTx(
            tx,
            branchId,
            items.map((i) => ({ productId: i.productId, quantity: i.quantity }))
          );

          // If original branch exists, release original reservation
          if (order.branchId) {
            await inventoryRepository.releaseStockReservationWithTx(
              tx,
              order.branchId,
              items.map((i) => ({ productId: i.productId, quantity: i.quantity }))
            );
          }
        } else {
          // If order is Pending (no reservation yet), verify destination has sufficient stock available
          const aggregatedMap = new Map<string, number>();
          for (const item of items) {
            aggregatedMap.set(item.productId, (aggregatedMap.get(item.productId) || 0) + item.quantity);
          }
          const sortedEntries = Array.from(aggregatedMap.entries()).sort(([a], [b]) => a.localeCompare(b));

          for (const [productId, quantity] of sortedEntries) {
            const [stock] = await tx
              .select()
              .from(inventory)
              .where(and(eq(inventory.branchId, branchId), eq(inventory.productId, productId)))
              .for('update')
              .limit(1);

            const available = stock ? stock.quantityOnHand - stock.reservedQuantity : 0;
            if (!stock || available < quantity) {
              throw new BusinessRuleError(
                `Insufficient available stock for product ${productId} at destination branch ${destBranch.name}. Available: ${Math.max(0, available)}, requested: ${quantity}`
              );
            }
          }
        }
      }

      // 7. Update order's branch
      const [updated] = await tx
        .update(orders)
        .set({
          branchId,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(orders.id, orderId))
        .returning();

      if (!updated) return null;

      // 8. Insert status history
      await tx.insert(orderStatusHistory).values({
        orderId,
        previousStatus: order.status,
        newStatus: order.status,
        changedById: changedById || ctx?.userId || null,
        notes: `Assigned dispatch branch: ${destBranch.name}`,
      });

      return updated;
    });
  }

  async updateBranch(orderId: string, branchId: string, changedById?: string, notes?: string) {
    return await this.assignFulfillmentBranchTx(orderId, branchId, changedById);
  }

  async updatePaymentStatus(
    orderId: string,
    paymentStatus: 'Pending' | 'Processing' | 'Paid' | 'Partial' | 'Failed' | 'Cancelled' | 'Expired' | 'Refunded' | 'Partially Refunded',
    paymentReference?: string
  ) {
    const updateData: Record<string, unknown> = {
      paymentStatus,
      updatedAt: new Date().toISOString(),
    };
    if (paymentReference) {
      updateData.paymentReference = paymentReference;
    }

    const [updated] = await db
      .update(orders)
      .set(updateData)
      .where(eq(orders.id, orderId))
      .returning();

    return updated || null;
  }
}

export const ordersRepository = new OrdersRepository();
