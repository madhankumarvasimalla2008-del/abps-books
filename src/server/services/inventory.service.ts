import { inventoryRepository } from '../repositories/inventory.repository';
import { AdjustInventoryInput, InventoryFilterInput, MovementFilterInput } from '../validation/inventory';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../errors';
import { AuthContext } from '../auth/types';

export class InventoryService {
  async listInventory(filters: InventoryFilterInput, ctx?: AuthContext) {
    if (ctx && (ctx.role === 'branch_admin' || ctx.role === 'warehouse')) {
      if (ctx.branchId) {
        filters.branchId = ctx.branchId;
      } else {
        filters.branchId = '00000000-0000-0000-0000-000000000000';
      }
    }
    return await inventoryRepository.findMany(filters);
  }

  async listMovements(filters: MovementFilterInput, ctx?: AuthContext) {
    if (ctx && (ctx.role === 'branch_admin' || ctx.role === 'warehouse')) {
      if (ctx.branchId) {
        filters.branchId = ctx.branchId;
      } else {
        filters.branchId = '00000000-0000-0000-0000-000000000000';
      }
    }
    return await inventoryRepository.findMovements(filters);
  }

  async getStock(branchId: string, productId: string) {
    const stock = await inventoryRepository.findStock(branchId, productId);
    return stock || { branchId, productId, quantityOnHand: 0, reservedQuantity: 0, reorderThreshold: 10 };
  }

  async adjustStock(input: AdjustInventoryInput, ctx?: AuthContext) {
    if (ctx && (ctx.role === 'branch_admin' || ctx.role === 'warehouse')) {
      if (!ctx.branchId || input.branchId !== ctx.branchId) {
        throw new ForbiddenError('You do not have permission to adjust inventory for another branch');
      }
    }

    try {
      return await inventoryRepository.adjustStockTx({
        ...input,
        performedBy: ctx?.userId || input.performedBy,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Inventory adjustment failed';
      throw new BusinessRuleError(msg);
    }
  }

  async validateStockAvailability(
    branchId: string,
    items: Array<{ productId: string; quantity: number }>
  ) {
    const insufficientItems = [];

    for (const item of items) {
      const stock = await inventoryRepository.findStock(branchId, item.productId);
      const available = stock ? stock.quantityOnHand - stock.reservedQuantity : 0;
      if (available < item.quantity) {
        insufficientItems.push({
          productId: item.productId,
          requested: item.quantity,
          available: Math.max(0, available),
        });
      }
    }

    if (insufficientItems.length > 0) {
      throw new BusinessRuleError(
        'Some items do not have sufficient stock in the selected branch',
        { insufficientItems }
      );
    }

    return true;
  }

  async reserveStock(branchId: string, items: Array<{ productId: string; quantity: number }>) {
    try {
      return await inventoryRepository.reserveStockTx(branchId, items);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Stock reservation failed';
      throw new BusinessRuleError(msg);
    }
  }

  async releaseReservation(branchId: string, items: Array<{ productId: string; quantity: number }>) {
    try {
      return await inventoryRepository.releaseStockReservationTx(branchId, items);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Releasing stock reservation failed';
      throw new BusinessRuleError(msg);
    }
  }

  async deductDispatchedStock(
    branchId: string,
    items: Array<{ productId: string; quantity: number }>,
    orderNumber: string,
    performedBy?: string
  ) {
    try {
      return await inventoryRepository.deductDispatchedStockTx(
        branchId,
        items,
        orderNumber,
        performedBy
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Dispatch stock deduction failed';
      throw new BusinessRuleError(msg);
    }
  }
}

export const inventoryService = new InventoryService();
