import { and, desc, eq, lte, sql } from 'drizzle-orm';
import { db } from '@/db';
import { inventory, inventoryMovements, products, branches } from '@/db/schema';
import { AdjustInventoryInput, InventoryFilterInput, MovementFilterInput } from '../validation/inventory';
import { BusinessRuleError } from '../errors';

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class InventoryRepository {
  private aggregateAndSortItems(items: Array<{ productId: string; quantity: number }>): Array<[string, number]> {
    const aggregatedMap = new Map<string, number>();
    for (const item of items) {
      aggregatedMap.set(item.productId, (aggregatedMap.get(item.productId) || 0) + item.quantity);
    }
    return Array.from(aggregatedMap.entries()).sort(([a], [b]) => a.localeCompare(b));
  }

  async findStock(branchId: string, productId: string) {
    const [row] = await db
      .select()
      .from(inventory)
      .where(and(eq(inventory.branchId, branchId), eq(inventory.productId, productId)))
      .limit(1);
    return row || null;
  }

  async findMany(filters: InventoryFilterInput) {
    const conditions = [];

    if (filters.branchId) {
      conditions.push(eq(inventory.branchId, filters.branchId));
    }
    if (filters.productId) {
      conditions.push(eq(inventory.productId, filters.productId));
    }
    if (filters.lowStockOnly) {
      conditions.push(lte(inventory.quantityOnHand, inventory.reorderThreshold));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalRes] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(inventory)
      .where(whereClause);

    const total = totalRes?.count || 0;
    const page = filters.page || 1;
    const pageSize = filters.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const data = await db
      .select({
        id: inventory.id,
        branchId: inventory.branchId,
        branchName: branches.name,
        branchCode: branches.code,
        productId: inventory.productId,
        productTitle: products.title,
        productSku: products.sku,
        productIsbn: products.isbn,
        quantityOnHand: inventory.quantityOnHand,
        reservedQuantity: inventory.reservedQuantity,
        availableQuantity: sql<number>`${inventory.quantityOnHand} - ${inventory.reservedQuantity}`,
        reorderThreshold: inventory.reorderThreshold,
        aisleLocation: inventory.aisleLocation,
        rackLocation: inventory.rackLocation,
        shelfLocation: inventory.shelfLocation,
        binLocation: inventory.binLocation,
        updatedAt: inventory.updatedAt,
      })
      .from(inventory)
      .innerJoin(branches, eq(inventory.branchId, branches.id))
      .innerJoin(products, eq(inventory.productId, products.id))
      .where(whereClause)
      .orderBy(desc(inventory.updatedAt))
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

  async findMovements(filters: MovementFilterInput) {
    const conditions = [];

    if (filters.branchId) {
      conditions.push(eq(inventoryMovements.branchId, filters.branchId));
    }
    if (filters.productId) {
      conditions.push(eq(inventoryMovements.productId, filters.productId));
    }
    if (filters.movementType) {
      conditions.push(eq(inventoryMovements.movementType, filters.movementType));
    }
    if (filters.referenceType) {
      conditions.push(eq(inventoryMovements.referenceType, filters.referenceType));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalRes] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(inventoryMovements)
      .where(whereClause);

    const total = totalRes?.count || 0;
    const page = filters.page || 1;
    const pageSize = filters.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const data = await db
      .select({
        id: inventoryMovements.id,
        inventoryId: inventoryMovements.inventoryId,
        branchId: inventoryMovements.branchId,
        branchName: branches.name,
        productId: inventoryMovements.productId,
        productTitle: products.title,
        productSku: products.sku,
        movementType: inventoryMovements.movementType,
        quantity: inventoryMovements.quantity,
        previousQuantity: inventoryMovements.previousQuantity,
        newQuantity: inventoryMovements.newQuantity,
        referenceType: inventoryMovements.referenceType,
        referenceId: inventoryMovements.referenceId,
        notes: inventoryMovements.notes,
        performedBy: inventoryMovements.performedBy,
        createdAt: inventoryMovements.createdAt,
      })
      .from(inventoryMovements)
      .innerJoin(branches, eq(inventoryMovements.branchId, branches.id))
      .innerJoin(products, eq(inventoryMovements.productId, products.id))
      .where(whereClause)
      .orderBy(desc(inventoryMovements.createdAt))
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

  async adjustStockTx(input: AdjustInventoryInput) {
    return await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(inventory)
        .where(and(eq(inventory.branchId, input.branchId), eq(inventory.productId, input.productId)))
        .for('update')
        .limit(1);

      const previousQty = existing ? existing.quantityOnHand : 0;
      const newQty = previousQty + input.quantityDelta;

      if (newQty < 0) {
        throw new Error(
          `Insufficient stock. Available: ${previousQty}, Requested reduction: ${Math.abs(input.quantityDelta)}`
        );
      }

      // On-hand stock may never drop below what is already reserved for open orders.
      const reserved = existing ? existing.reservedQuantity : 0;
      if (newQty < reserved) {
        throw new Error(
          `Insufficient stock. ${reserved} unit(s) are reserved for open orders; on-hand stock cannot go below that (requested on-hand: ${newQty})`
        );
      }

      let invId = existing?.id;

      if (existing) {
        const [updated] = await tx
          .update(inventory)
          .set({
            quantityOnHand: newQty,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(inventory.id, existing.id))
          .returning();
        invId = updated.id;
      } else {
        const [created] = await tx
          .insert(inventory)
          .values({
            branchId: input.branchId,
            productId: input.productId,
            quantityOnHand: newQty,
            reservedQuantity: 0,
            reorderThreshold: 10,
          })
          .returning();
        invId = created.id;
      }

      const [movement] = await tx
        .insert(inventoryMovements)
        .values({
          inventoryId: invId,
          branchId: input.branchId,
          productId: input.productId,
          movementType: input.movementType,
          quantity: input.quantityDelta,
          previousQuantity: previousQty,
          newQuantity: newQty,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          notes: input.notes,
          performedBy: input.performedBy,
        })
        .returning();

      return {
        inventoryId: invId,
        previousQuantity: previousQty,
        newQuantity: newQty,
        movement,
      };
    });
  }

  /**
   * Reserves available stock (quantityOnHand - reservedQuantity) for every item inside `tx`.
   * Rows are locked FOR UPDATE in a stable (productId) order to avoid deadlocks between concurrent
   * orders; any shortfall throws and the caller's transaction rolls back every reservation.
   */
  async reserveStockWithTx(
    tx: DbTransaction,
    branchId: string,
    items: Array<{ productId: string; quantity: number; label?: string }>
  ) {
    const labels = new Map(items.map((i) => [i.productId, i.label]));
    const sortedEntries = this.aggregateAndSortItems(items);

    for (const [productId, quantity] of sortedEntries) {
      const [stock] = await tx
        .select()
        .from(inventory)
        .where(and(eq(inventory.branchId, branchId), eq(inventory.productId, productId)))
        .for('update')
        .limit(1);

      const available = stock ? stock.quantityOnHand - stock.reservedQuantity : 0;
      if (!stock || available < quantity) {
        const name = labels.get(productId) ? `"${labels.get(productId)}"` : `product ${productId}`;
        throw new BusinessRuleError(
          `Insufficient available stock for ${name} at branch ${branchId}. Available: ${Math.max(0, available)}, requested: ${quantity}`
        );
      }

      await tx
        .update(inventory)
        .set({
          reservedQuantity: stock.reservedQuantity + quantity,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(inventory.id, stock.id));
    }

    return true;
  }

  async reserveStockTx(branchId: string, items: Array<{ productId: string; quantity: number }>) {
    return await db.transaction(async (tx) => {
      return await this.reserveStockWithTx(tx, branchId, items);
    });
  }

  async releaseStockReservationWithTx(
    tx: DbTransaction,
    branchId: string,
    items: Array<{ productId: string; quantity: number }>
  ) {
    const sortedEntries = this.aggregateAndSortItems(items);

    for (const [productId, quantity] of sortedEntries) {
      const [stock] = await tx
        .select()
        .from(inventory)
        .where(and(eq(inventory.branchId, branchId), eq(inventory.productId, productId)))
        .for('update')
        .limit(1);

      if (stock) {
        const newReserved = Math.max(0, stock.reservedQuantity - quantity);
        await tx
          .update(inventory)
          .set({
            reservedQuantity: newReserved,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(inventory.id, stock.id));
      }
    }

    return true;
  }

  async releaseStockReservationTx(branchId: string, items: Array<{ productId: string; quantity: number }>) {
    return await db.transaction(async (tx) => {
      return await this.releaseStockReservationWithTx(tx, branchId, items);
    });
  }

  async deductDispatchedStockWithTx(
    tx: DbTransaction,
    branchId: string,
    items: Array<{ productId: string; quantity: number }>,
    orderNumber: string,
    performedBy?: string,
    consumeReservation = true
  ) {
    const sortedEntries = this.aggregateAndSortItems(items);

      for (const [productId, quantity] of sortedEntries) {
        const [stock] = await tx
          .select()
          .from(inventory)
          .where(and(eq(inventory.branchId, branchId), eq(inventory.productId, productId)))
          .for('update')
          .limit(1);

        if (!stock) {
          throw new BusinessRuleError(
            `Cannot dispatch: inventory record not found for product ${productId} at branch ${branchId}`
          );
        }

        const newOnHand = stock.quantityOnHand - quantity;
        if (newOnHand < 0) {
          throw new BusinessRuleError(
            `Cannot dispatch: insufficient on-hand stock for product ${productId} at branch ${branchId}. On hand: ${stock.quantityOnHand}, required: ${quantity}`
          );
        }

        // An order without its own reservation must not consume units reserved by other orders.
        if (!consumeReservation && stock.quantityOnHand - stock.reservedQuantity < quantity) {
          throw new BusinessRuleError(
            `Cannot dispatch: insufficient unreserved stock for product ${productId} at branch ${branchId}. Available: ${Math.max(0, stock.quantityOnHand - stock.reservedQuantity)}, required: ${quantity}`
          );
        }

        const newReserved = consumeReservation
          ? Math.max(0, stock.reservedQuantity - quantity)
          : stock.reservedQuantity;

        await tx
          .update(inventory)
          .set({
            quantityOnHand: newOnHand,
            reservedQuantity: newReserved,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(inventory.id, stock.id));

        await tx
          .insert(inventoryMovements)
          .values({
            inventoryId: stock.id,
            branchId,
            productId,
            movementType: 'Outward (Order)',
            quantity: -quantity,
            previousQuantity: stock.quantityOnHand,
            newQuantity: newOnHand,
            referenceType: 'Order',
            referenceId: orderNumber,
            notes: `Dispatched for order ${orderNumber}`,
            performedBy: performedBy || null,
          });
      }

      return true;
  }

  async deductDispatchedStockTx(
    branchId: string,
    items: Array<{ productId: string; quantity: number }>,
    orderNumber: string,
    performedBy?: string
  ) {
    return await db.transaction(async (tx) => {
      return await this.deductDispatchedStockWithTx(tx, branchId, items, orderNumber, performedBy);
    });
  }
}

export const inventoryRepository = new InventoryRepository();
