import { ForbiddenError } from '../errors';
import { extractAuthContext, requireAuth, requireRole, UserRole } from '../auth/guard';

/**
 * Catalogue visibility rules.
 *
 * 'public' — what customers (and anonymous visitors) may see: ABPS-approved, not discontinued,
 *            not soft-deleted, and in an active category.
 * 'staff'  — internal catalogue management view (includes products awaiting approval).
 */
export type CatalogScope = 'public' | 'staff';

export const CATALOG_STAFF_ROLES: UserRole[] = ['admin', 'branch_admin', 'warehouse', 'sales'];

/** Product statuses that are never shown to customers. */
export const PUBLICLY_HIDDEN_PRODUCT_STATUSES = ['discontinued'] as const;

export interface CatalogVisibilityFields {
  isAbpsApproved?: boolean | null;
  status?: string | null;
  categoryIsActive?: boolean | null;
  deletedAt?: string | null;
}

/** Fail-closed check: a missing approval or category flag means "not visible". */
export function isPubliclyVisibleProduct(product: CatalogVisibilityFields | null | undefined): boolean {
  if (!product) return false;
  if (product.deletedAt) return false;
  if (product.isAbpsApproved !== true) return false;
  if (product.categoryIsActive !== true) return false;
  return !(PUBLICLY_HIDDEN_PRODUCT_STATUSES as readonly string[]).includes(product.status ?? '');
}

/**
 * Resolves the catalogue scope for a request. The staff view must be requested explicitly with
 * `?scope=admin` and is only granted to authenticated staff; anything else gets the public view.
 * Staff browsing the storefront therefore see exactly what customers see.
 */
export async function resolveCatalogScope(req: Request): Promise<CatalogScope> {
  const requested = new URL(req.url).searchParams.get('scope');
  if (requested !== 'admin') {
    return 'public';
  }
  const ctx = requireAuth(await extractAuthContext(req));
  requireRole(ctx, CATALOG_STAFF_ROLES);
  if (!ctx.isStaff) {
    throw new ForbiddenError('Staff catalogue view requires a staff account');
  }
  return 'staff';
}
