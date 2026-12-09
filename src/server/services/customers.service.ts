import { customersRepository } from '../repositories/customers.repository';
import { CreateCustomerInput, CustomerAddressInput, CustomerFilterInput, UpdateCustomerAddressInput, UpdateCustomerInput } from '../validation/customers';
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../errors';
import { AuthContext } from '../auth/types';
import { db } from '@/db';
import { authUsers } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { createSupabaseAdminClient } from '@/lib/supabase/server';
import { UserRole } from '../auth/types';
import { assertBranchAccess, hasGlobalAccess, resolveBranchScope } from '../auth/guard';

/** Staff roles allowed to work with customer records (warehouse staff have no customer-data access). */
export const CUSTOMER_STAFF_ROLES: UserRole[] = ['admin', 'branch_admin', 'sales'];

export class CustomersService {
  /**
   * Central ownership / branch check for a customer record.
   * - Customers: only their own record (identity from the session, never from the request).
   * - Staff: only CUSTOMER_STAFF_ROLES; branch-scoped staff only for customers of their branch.
   */
  private async assertCustomerAccess(userId: string, ctx: AuthContext | undefined, ownMessage: string) {
    if (!ctx) return;
    if (ctx.role === 'customer') {
      if (ctx.userId !== userId) throw new ForbiddenError(ownMessage);
      return;
    }
    if (!CUSTOMER_STAFF_ROLES.includes(ctx.role)) {
      throw new ForbiddenError('Access denied: your role cannot access customer records');
    }
    if (hasGlobalAccess(ctx)) return;
    const customer = await customersRepository.findById(userId);
    if (!customer) {
      throw new NotFoundError('Customer', userId);
    }
    assertBranchAccess(ctx, customer.defaultBranchId);
  }

  async listCustomers(filters: CustomerFilterInput, ctx?: AuthContext) {
    if (ctx) {
      filters.branchId = resolveBranchScope(ctx, filters.branchId) ?? filters.branchId;
    }
    return await customersRepository.findMany(filters);
  }

  async getCustomerById(id: string, ctx?: AuthContext) {
    await this.assertCustomerAccess(id, ctx, 'You can only view your own profile');

    const customer = await customersRepository.findById(id);
    if (!customer) {
      throw new NotFoundError('Customer', id);
    }
    return customer;
  }

  async createCustomer(input: CreateCustomerInput, ctx?: AuthContext) {
    if (ctx) {
      if (!CUSTOMER_STAFF_ROLES.includes(ctx.role)) {
        throw new ForbiddenError('Access denied: your role cannot create customer records');
      }
      // Branch staff can only register customers into their own branch.
      const scope = resolveBranchScope(ctx, input.preferredBranchId);
      if (scope) input = { ...input, preferredBranchId: scope };
    }

    const existing = await customersRepository.findByEmail(input.email);
    if (existing) {
      throw new ConflictError(`User with email '${input.email}' already exists`);
    }

    return await customersRepository.createCustomerTx(input);
  }

  async updateCustomer(id: string, input: UpdateCustomerInput, ctx?: AuthContext) {
    await this.assertCustomerAccess(id, ctx, 'You can only update your own profile');
    if (ctx?.role === 'customer' && input.status !== undefined) {
      throw new ForbiddenError('Customers cannot change their account status');
    }
    if (ctx && ctx.role !== 'customer' && input.preferredBranchId !== undefined) {
      // Branch staff cannot move a customer to another branch.
      resolveBranchScope(ctx, input.preferredBranchId);
    }

    const existing = await customersRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Customer', id);
    }

    const updated = await customersRepository.updateCustomer(id, input);
    if (!updated) {
      throw new NotFoundError('Customer', id);
    }
    return updated;
  }

  async listAddresses(userId: string, ctx?: AuthContext) {
    await this.assertCustomerAccess(userId, ctx, 'You can only view your own addresses');

    return await customersRepository.listAddresses(userId);
  }

  async getAddressById(userId: string, addressId: string, ctx?: AuthContext) {
    await this.assertCustomerAccess(userId, ctx, 'You can only view your own addresses');

    const address = await customersRepository.findAddressById(userId, addressId);
    if (!address) {
      throw new NotFoundError('Address', addressId);
    }
    return address;
  }

  async createAddress(userId: string, input: CustomerAddressInput, ctx?: AuthContext) {
    await this.assertCustomerAccess(userId, ctx, 'You can only add addresses to your own profile');

    return await customersRepository.createAddress(userId, input);
  }

  async updateAddress(userId: string, addressId: string, input: UpdateCustomerAddressInput, ctx?: AuthContext) {
    await this.assertCustomerAccess(userId, ctx, 'You can only update your own addresses');

    const updated = await customersRepository.updateAddress(userId, addressId, input);
    if (!updated) {
      throw new NotFoundError('Address', addressId);
    }
    return updated;
  }

  async deleteAddress(userId: string, addressId: string, ctx?: AuthContext) {
    await this.assertCustomerAccess(userId, ctx, 'You can only delete your own addresses');

    const deleted = await customersRepository.deleteAddress(userId, addressId);
    if (!deleted) {
      throw new NotFoundError('Address', addressId);
    }
    return true;
  }

  async setDefaultAddress(userId: string, addressId: string, ctx?: AuthContext) {
    await this.assertCustomerAccess(userId, ctx, 'You can only modify your own addresses');

    const updated = await customersRepository.setDefaultAddress(userId, addressId);
    if (!updated) {
      throw new NotFoundError('Address', addressId);
    }
    return updated;
  }

  async deleteCustomerMe(ctx: AuthContext) {
    if (!ctx || !ctx.userId) {
      throw new UnauthorizedError('Authentication required to access this resource');
    }

    if (ctx.role === 'admin' || ctx.isStaff) {
      throw new ForbiddenError('Administrative accounts cannot be deleted via the customer portal');
    }

    const [user] = await db
      .select({ id: authUsers.id, deletedAt: authUsers.deletedAt })
      .from(authUsers)
      .where(eq(authUsers.id, ctx.userId))
      .limit(1);

    if (!user) {
      throw new NotFoundError('Customer', ctx.userId);
    }

    const wasAlreadyDeleted = Boolean(user.deletedAt);

    // If not yet deactivated, deactivate database profile first
    if (!wasAlreadyDeleted) {
      await customersRepository.deleteCustomer(ctx.userId);
    }

    // Attempt identity provider revocation
    let authRevoked = false;
    let authErrorDetails: string | null = null;

    if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const admin = createSupabaseAdminClient();
        const { error } = await admin.auth.admin.deleteUser(ctx.userId);
        if (error) {
          const msg = error.message?.toLowerCase() || '';
          if (error.status === 404 || msg.includes('not found') || msg.includes('user not found')) {
            authRevoked = true;
          } else {
            authErrorDetails = error.message;
            console.warn('[customers.service] Supabase auth credential deletion failed:', error.message);
          }
        } else {
          authRevoked = true;
        }
      } catch (err) {
        authErrorDetails = err instanceof Error ? err.message : 'Unknown error';
        console.warn('[customers.service] Supabase auth credential deletion threw:', authErrorDetails);
      }
    } else {
      authRevoked = false;
    }

    if (wasAlreadyDeleted) {
      if (authRevoked) {
        return {
          deactivated: true,
          authRevoked: true,
          message: 'Account is already deactivated',
        };
      }
      if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
        return {
          deactivated: true,
          authRevoked: false,
          message: 'Account is already deactivated; authentication credentials could not be revoked (service role key not configured).',
        };
      }
      return {
        deactivated: true,
        authRevoked: false,
        message: 'Account is already deactivated, but authentication credential revocation failed. Retrying may resolve this issue.',
      };
    }

    // Newly deactivated profile
    if (authRevoked) {
      return {
        deactivated: true,
        authRevoked: true,
        message: 'Account has been successfully deactivated',
      };
    }

    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return {
        deactivated: true,
        authRevoked: false,
        message: 'Account profile has been deactivated, but identity provider credentials could not be revoked because the service role key is not configured.',
      };
    }

    return {
      deactivated: true,
      authRevoked: false,
      message: 'Account profile has been deactivated, but authentication credential revocation failed. Retrying may resolve this issue.',
    };
  }
}

export const customersService = new CustomersService();
