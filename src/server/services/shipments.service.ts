import { shipmentsRepository } from '../repositories/shipments.repository';
import { ordersRepository } from '../repositories/orders.repository';
import { CreateShipmentInput, ShipmentFilterInput, UpdateShipmentStatusInput } from '../validation/shipments';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../errors';
import { AuthContext } from '../auth/types';

export class ShipmentsService {
  async listShipments(filters: ShipmentFilterInput, ctx?: AuthContext) {
    if (ctx) {
      if (ctx.role === 'customer') {
        throw new ForbiddenError('Customers cannot list all shipments');
      }
      if (ctx.role === 'branch_admin' || ctx.role === 'warehouse') {
        if (ctx.branchId) {
          filters.originBranchId = ctx.branchId;
        } else {
          filters.originBranchId = '00000000-0000-0000-0000-000000000000';
        }
      }
    }
    return await shipmentsRepository.findMany(filters);
  }

  async getShipmentById(id: string, ctx?: AuthContext) {
    const shipment = await shipmentsRepository.findById(id);
    if (!shipment) {
      throw new NotFoundError('Shipment', id);
    }

    if (ctx) {
      if (ctx.role === 'customer') {
        const order = await ordersRepository.findById(shipment.orderId);
        if (!order || order.userId !== ctx.userId) {
          throw new ForbiddenError('You do not have permission to view this shipment');
        }
        // Redact internal notes for customer
        return {
          ...shipment,
          notes: undefined,
        };
      }
      if (ctx.role === 'branch_admin' || ctx.role === 'warehouse') {
        if (!ctx.branchId || !shipment.originBranchId || shipment.originBranchId !== ctx.branchId) {
          throw new ForbiddenError('You do not have permission to view shipments for this branch');
        }
      }
    }

    return shipment;
  }

  async getShipmentByOrderId(orderId: string, ctx?: AuthContext) {
    const shipment = await shipmentsRepository.findByOrderId(orderId);
    if (!shipment) {
      throw new NotFoundError('Shipment for Order', orderId);
    }

    if (ctx) {
      if (ctx.role === 'customer') {
        const order = await ordersRepository.findById(orderId);
        if (!order || order.userId !== ctx.userId) {
          throw new ForbiddenError('You do not have permission to view this shipment');
        }
        return {
          ...shipment,
          notes: undefined,
        };
      }
      if (ctx.role === 'branch_admin' || ctx.role === 'warehouse') {
        if (!ctx.branchId || !shipment.originBranchId || shipment.originBranchId !== ctx.branchId) {
          throw new ForbiddenError('You do not have permission to view shipments for this branch');
        }
      }
    }

    return shipment;
  }

  async getOrderTracking(orderId: string, ctx?: AuthContext) {
    const order = await ordersRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError('Order', orderId);
    }

    if (ctx) {
      if (ctx.role === 'customer') {
        if (order.userId !== ctx.userId) {
          throw new ForbiddenError('You do not have permission to view tracking for this order');
        }
      } else if (ctx.role === 'branch_admin' || ctx.role === 'warehouse' || ctx.role === 'sales') {
        if (!ctx.branchId || order.branchId !== ctx.branchId) {
          throw new ForbiddenError('You do not have permission to view shipments for this branch');
        }
      }
    }

    const shipment = await shipmentsRepository.findByOrderIdWithMilestones(orderId);

    const isCustomer = ctx?.role === 'customer';

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      orderStatus: order.status,
      shipment: shipment
        ? {
            id: shipment.id,
            trackingNumber: shipment.trackingNumber,
            carrier: shipment.carrier,
            status: shipment.status,
            originBranchId: shipment.originBranchId,
            branchName: shipment.branchName,
            destinationAddress: shipment.destinationAddress,
            estimatedDeliveryDate: shipment.estimatedDeliveryDate,
            actualDeliveryDate: shipment.actualDeliveryDate,
            milestones: shipment.milestones || [],
            ...(!isCustomer ? { notes: shipment.notes } : {}),
          }
        : null,
      statusHistory: (order.statusHistory || []).map((h) => ({
        id: h.id,
        previousStatus: h.previousStatus,
        newStatus: h.newStatus,
        createdAt: h.createdAt,
        ...(!isCustomer
          ? { notes: h.notes, changedById: h.changedById, changedByName: h.changedByName }
          : {}),
      })),
      message: shipment ? undefined : 'Shipment has not been dispatched yet.',
    };
  }

  async createShipment(input: CreateShipmentInput, ctx?: AuthContext) {
    const order = await ordersRepository.findById(input.orderId);
    if (!order) {
      throw new NotFoundError('Order', input.orderId);
    }

    if (ctx) {
      if (ctx.role === 'customer') {
        throw new ForbiddenError('Customers cannot create shipments');
      }
      if (ctx.role === 'branch_admin' || ctx.role === 'warehouse') {
        if (!ctx.branchId || !order.branchId || order.branchId !== ctx.branchId) {
          throw new ForbiddenError('You do not have permission to create shipments for this branch');
        }
      }
    }

    const existingShipment = await shipmentsRepository.findByOrderId(input.orderId);
    if (existingShipment) {
      throw new BusinessRuleError(`Shipment already exists for order ${order.orderNumber}`);
    }

    const shipment = await shipmentsRepository.createShipmentTx({
      ...input,
      originBranchId: input.originBranchId || order.branchId || undefined,
    });

    return shipment;
  }

  async addMilestone(shipmentId: string, input: UpdateShipmentStatusInput, ctx?: AuthContext) {
    const shipment = await shipmentsRepository.findById(shipmentId);
    if (!shipment) {
      throw new NotFoundError('Shipment', shipmentId);
    }

    if (ctx) {
      if (ctx.role === 'customer') {
        throw new ForbiddenError('Customers cannot update shipment milestones');
      }
      if (ctx.role === 'branch_admin' || ctx.role === 'warehouse') {
        if (!ctx.branchId || !shipment.originBranchId || shipment.originBranchId !== ctx.branchId) {
          throw new ForbiddenError('You do not have permission to update shipments for this branch');
        }
      }
    }

    const result = await shipmentsRepository.addMilestoneTx(shipmentId, input);
    if (!result) {
      throw new NotFoundError('Shipment', shipmentId);
    }

    return result;
  }
}

export const shipmentsService = new ShipmentsService();
