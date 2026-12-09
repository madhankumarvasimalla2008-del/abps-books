import { AuthContext, UserRole } from './types';
export type { AuthContext, UserRole };
import { UnauthorizedError, ForbiddenError } from '../errors';
import { resolveAuthContextFromRequest } from './session';

/**
 * Ensures that an active user session context exists.
 */
export function requireAuth(ctx?: AuthContext | null): AuthContext {
  if (!ctx || !ctx.userId) {
    throw new UnauthorizedError('Authentication required to access this resource');
  }
  return ctx;
}

/**
 * Ensures the authenticated user possesses one of the allowed roles.
 */
export function requireRole(ctx: AuthContext, allowedRoles: UserRole[]): void {
  if (!allowedRoles.includes(ctx.role)) {
    throw new ForbiddenError(
      `Access denied. Required role: [${allowedRoles.join(', ')}], current role: '${ctx.role}'`
    );
  }
}

/**
 * Branch authorization model (single source of truth).
 *
 * - 'admin' (central administrator) has global access.
 * - Branch-scoped staff roles may only act on their assigned branch. A branch-scoped user with no
 *   valid branch assignment is denied — never treated as global.
 * - Customers have no branch-level staff access (customer data is protected by ownership checks).
 *
 * 'sales' is branch-scoped: least privilege, and consistent with existing order-tracking rules.
 * To grant sales global access instead, change BRANCH_SCOPED_ROLES only.
 */
export const GLOBAL_ACCESS_ROLES: UserRole[] = ['admin'];
export const BRANCH_SCOPED_ROLES: UserRole[] = ['branch_admin', 'warehouse', 'sales'];

export function hasGlobalAccess(ctx: AuthContext): boolean {
  return GLOBAL_ACCESS_ROLES.includes(ctx.role);
}

export function isBranchScoped(ctx: AuthContext): boolean {
  return BRANCH_SCOPED_ROLES.includes(ctx.role);
}

/**
 * Resolves the branch a staff caller is limited to.
 * Returns null for global roles (the caller's own filter, if any, may be used as-is).
 * Returns the assigned branch for branch-scoped roles.
 * Throws ForbiddenError when the role has no staff branch access, has no branch assignment, or
 * explicitly requests a different branch (client-supplied branch IDs never widen access).
 */
const DEFAULT_BRANCH_DENIED = 'You do not have permission to access resources for this branch';

export function resolveBranchScope(
  ctx: AuthContext,
  requestedBranchId?: string | null,
  deniedMessage = DEFAULT_BRANCH_DENIED
): string | null {
  if (hasGlobalAccess(ctx)) {
    return null;
  }
  if (!isBranchScoped(ctx)) {
    throw new ForbiddenError('Access denied: staff branch access required');
  }
  if (!ctx.branchId) {
    throw new ForbiddenError('Access denied: your account has no branch assignment');
  }
  if (requestedBranchId && requestedBranchId !== ctx.branchId) {
    throw new ForbiddenError(deniedMessage);
  }
  return ctx.branchId;
}

/**
 * Ensures the caller may act on a resource belonging to `resourceBranchId`.
 * Branch-scoped staff are denied for resources with no branch (e.g. unassigned orders).
 */
export function assertBranchAccess(
  ctx: AuthContext,
  resourceBranchId: string | null | undefined,
  deniedMessage = DEFAULT_BRANCH_DENIED
): void {
  const scope = resolveBranchScope(ctx);
  if (scope !== null && resourceBranchId !== scope) {
    throw new ForbiddenError(deniedMessage);
  }
}

/** Backwards-compatible alias. */
export function requireBranchAccess(ctx: AuthContext, branchId: string): void {
  assertBranchAccess(ctx, branchId);
}

/**
 * Extracts identity and authorization context from an incoming Request.
 * Resolves Supabase JWT/cookie sessions and safely queries PostgreSQL for business roles.
 *
 * SAFETY CONSTRAINT: Development identity headers (x-user-id, x-user-role, etc.)
 * are ONLY permitted in development/test environments.
 * In production (NODE_ENV === 'production'), dev header fallback is strictly disabled
 * and never trusted, returning null if no genuine Supabase auth session exists.
 */
export async function extractAuthContext(req: Request): Promise<AuthContext | null> {
  return await resolveAuthContextFromRequest(req);
}

