import { notificationsRepository } from '../repositories/notifications.repository';
import {
  CreateNotificationInput,
  NotificationFilterInput,
  UpdateNotificationInput,
} from '../validation/notifications';
import { BusinessRuleError, ForbiddenError, NotFoundError } from '../errors';
import { AuthContext } from '../auth/types';
import { hasGlobalAccess } from '../auth/guard';

/**
 * Notifications are personal. Only central administrators may act on other users' notifications;
 * customers and branch staff are limited to their own.
 */
function assertOwnNotification(ownerId: string, ctx: AuthContext | undefined, message: string) {
  if (ctx && !hasGlobalAccess(ctx) && ownerId !== ctx.userId) {
    throw new ForbiddenError(message);
  }
}

export class NotificationsService {
  async listNotifications(filters: NotificationFilterInput, ctx?: AuthContext) {
    if (ctx && !hasGlobalAccess(ctx)) {
      // Non-admin callers are always narrowed to their own notifications (requested userId ignored).
      filters.userId = ctx.userId;
    }
    return await notificationsRepository.findMany(filters);
  }

  async getUnreadCount(userId: string, ctx?: AuthContext) {
    assertOwnNotification(userId, ctx, 'You do not have permission to view notifications for this user');
    const count = await notificationsRepository.countUnread(userId);
    return { unreadCount: count };
  }

  async getNotificationById(id: string, ctx?: AuthContext) {
    const notification = await notificationsRepository.findById(id);
    if (!notification) {
      throw new NotFoundError('Notification', id);
    }

    assertOwnNotification(notification.userId, ctx, 'You do not have permission to view this notification');

    return notification;
  }

  async createNotification(input: CreateNotificationInput, ctx?: AuthContext) {
    if (ctx && ctx.role === 'customer' && input.userId !== ctx.userId) {
      throw new ForbiddenError('Customers cannot broadcast notifications to other users');
    }

    return await notificationsRepository.create(input);
  }

  async updateNotification(id: string, input: UpdateNotificationInput, ctx?: AuthContext) {
    const existing = await notificationsRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Notification', id);
    }

    assertOwnNotification(existing.userId, ctx, 'You do not have permission to modify this notification');

    const updated = await notificationsRepository.update(id, input);
    if (!updated) {
      throw new NotFoundError('Notification', id);
    }

    return updated;
  }

  async markAsRead(id: string, ctx?: AuthContext) {
    return await this.updateNotification(id, { isRead: true }, ctx);
  }

  async markAllAsRead(userId: string, ctx?: AuthContext) {
    assertOwnNotification(userId, ctx, 'You do not have permission to update notifications for this user');

    return await notificationsRepository.markAllAsRead(userId);
  }

  async deleteNotification(id: string, ctx?: AuthContext) {
    const existing = await notificationsRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Notification', id);
    }

    assertOwnNotification(existing.userId, ctx, 'You do not have permission to delete this notification');

    const deleted = await notificationsRepository.delete(id);
    if (!deleted) {
      throw new NotFoundError('Notification', id);
    }

    return deleted;
  }
}

export const notificationsService = new NotificationsService();
