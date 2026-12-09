import './setup';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import { and } from 'drizzle-orm';

import { isPubliclyVisibleProduct } from '../src/server/services/catalog-visibility';
import { productsRepository, publicProductConditions } from '../src/server/repositories/products.repository';
import { categoriesRepository } from '../src/server/repositories/categories.repository';
import { productsService } from '../src/server/services/products.service';
import { categoriesService } from '../src/server/services/categories.service';
import { ordersService } from '../src/server/services/orders.service';
import { BusinessRuleError, NotFoundError } from '../src/server/errors';
import { GET as listProductsRoute } from '../src/app/api/products/route';
import { GET as getProductRoute } from '../src/app/api/products/[id]/route';
import { GET as listCategoriesRoute } from '../src/app/api/categories/route';
import {
  canUseDemoFixtures,
  requestCatalogApi,
  resolveCatalogLoad,
} from '../src/lib/catalog-client';
import {
  buildCreateProductPayload,
  mapApiProductToFrontend,
} from '../src/context/ProductContext';
import { MOCK_PRODUCTS } from '../src/data/mockData';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const CATEGORY_ID = '22222222-2222-4222-8222-222222222222';

function productRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: PRODUCT_ID,
    title: 'Mathematics Class 10',
    isbn: '9788174504852',
    sku: 'NCERT-MTH-10',
    categoryId: CATEGORY_ID,
    categoryName: 'Textbooks',
    publisher: 'NCERT',
    author: 'NCERT',
    edition: '2026',
    academicYear: '2026-27',
    grade: 'Class 10',
    subject: 'Mathematics',
    description: null,
    coverImageUrl: null,
    language: 'English',
    pages: 300,
    weightGrams: 400,
    mrp: '300.00',
    sellingPrice: '280.00',
    bulkDiscountPercent: '0.00',
    bulkThreshold: 0,
    isFeatured: false,
    isAbpsApproved: true,
    status: 'in_stock',
    categoryIsActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const ENV = process.env as Record<string, string | undefined>;

describe('Prompt 1: Production catalogue visibility & demo-data isolation', () => {
  const originalEnv = ENV.NODE_ENV;
  const originalFindMany = productsRepository.findMany;
  const originalFindById = productsRepository.findById;
  const originalCatFindMany = categoriesRepository.findMany;
  const originalCatFindById = categoriesRepository.findById;

  afterEach(() => {
    ENV.NODE_ENV = originalEnv;
    productsRepository.findMany = originalFindMany;
    productsRepository.findById = originalFindById;
    categoriesRepository.findMany = originalCatFindMany;
    categoriesRepository.findById = originalCatFindById;
  });

  describe('Visibility rule', () => {
    it('only approved, non-discontinued, non-deleted products in active categories are public', () => {
      assert.equal(isPubliclyVisibleProduct(productRecord()), true);
      assert.equal(isPubliclyVisibleProduct(productRecord({ isAbpsApproved: false })), false);
      assert.equal(isPubliclyVisibleProduct(productRecord({ status: 'discontinued' })), false);
      assert.equal(isPubliclyVisibleProduct(productRecord({ categoryIsActive: false })), false);
      assert.equal(isPubliclyVisibleProduct(productRecord({ deletedAt: '2026-02-01T00:00:00Z' })), false);
      // out of stock is still listed (shown as unavailable), not hidden
      assert.equal(isPubliclyVisibleProduct(productRecord({ status: 'out_of_stock' })), true);
    });

    it('fails closed when approval or category state is unknown', () => {
      assert.equal(isPubliclyVisibleProduct(productRecord({ isAbpsApproved: undefined })), false);
      assert.equal(isPubliclyVisibleProduct(productRecord({ categoryIsActive: undefined })), false);
      assert.equal(isPubliclyVisibleProduct(null), false);
    });

    it('public SQL filter enforces approval, status, deletion and category state', () => {
      const { sql, params } = new PgDialect().sqlToQuery(and(...publicProductConditions())!);
      assert.match(sql, /"products"\."deleted_at" is null/);
      assert.match(sql, /"products"\."is_abps_approved" = \$\d/);
      assert.match(sql, /"products"\."status" not in \(\$\d\)/);
      assert.match(sql, /"categories"\."is_active" = \$\d/);
      assert.deepEqual(params, [true, 'discontinued', true]);
    });
  });

  describe('Public product listing API', () => {
    let capturedOptions: unknown;
    let capturedFilters: any;

    beforeEach(() => {
      capturedOptions = undefined;
      productsRepository.findMany = (async (filters: any, options: unknown) => {
        capturedFilters = filters;
        capturedOptions = options;
        return { data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 } };
      }) as any;
    });

    it('anonymous requests always get the public view, even when asking for unapproved items', async () => {
      ENV.NODE_ENV = 'production';
      const res = await listProductsRoute(
        new NextRequest('https://abps.example.com/api/products?isAbpsApproved=false&status=discontinued')
      );
      assert.equal(res.status, 200);
      assert.deepEqual(capturedOptions, { publicOnly: true });
      // the public SQL conditions are ANDed with these filters, so the result is empty
      assert.equal(capturedFilters.isAbpsApproved, false);
    });

    it('rejects an anonymous request for the staff view with 401', async () => {
      ENV.NODE_ENV = 'production';
      const res = await listProductsRoute(new NextRequest('https://abps.example.com/api/products?scope=admin'));
      assert.equal(res.status, 401);
      assert.equal(capturedOptions, undefined);
    });

    it('rejects a customer requesting the staff view with 403', async () => {
      ENV.NODE_ENV = 'test';
      const res = await listProductsRoute(
        new NextRequest('https://abps.example.com/api/products?scope=admin', {
          headers: { 'x-user-id': 'cust-1', 'x-user-role': 'customer', 'x-user-email': 'c@example.com' },
        })
      );
      assert.equal(res.status, 403);
      assert.equal(capturedOptions, undefined);
    });

    it('gives authenticated staff the full catalogue (including products awaiting approval)', async () => {
      ENV.NODE_ENV = 'test';
      const res = await listProductsRoute(
        new NextRequest('https://abps.example.com/api/products?scope=admin', {
          headers: { 'x-user-id': 'admin-1', 'x-user-role': 'admin', 'x-user-email': 'a@example.com' },
        })
      );
      assert.equal(res.status, 200);
      assert.deepEqual(capturedOptions, { publicOnly: false });
    });

    it('staff browsing the storefront without scope=admin see only the public catalogue', async () => {
      ENV.NODE_ENV = 'test';
      await listProductsRoute(
        new NextRequest('https://abps.example.com/api/products', {
          headers: { 'x-user-id': 'admin-1', 'x-user-role': 'admin', 'x-user-email': 'a@example.com' },
        })
      );
      assert.deepEqual(capturedOptions, { publicOnly: true });
    });
  });

  describe('Direct product detail access', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['unapproved', { isAbpsApproved: false }],
      ['discontinued', { status: 'discontinued' }],
      ['in an inactive category', { categoryIsActive: false }],
    ];

    for (const [label, overrides] of cases) {
      it(`returns 404 to customers for a product that is ${label}`, async () => {
        ENV.NODE_ENV = 'production';
        productsRepository.findById = (async () => productRecord(overrides)) as any;
        const res = await getProductRoute(new NextRequest(`https://abps.example.com/api/products/${PRODUCT_ID}`), {
          params: Promise.resolve({ id: PRODUCT_ID }),
        });
        assert.equal(res.status, 404);
      });
    }

    it('returns 404 for a deleted product (repository excludes soft-deleted rows)', async () => {
      productsRepository.findById = (async () => null) as any;
      await assert.rejects(productsService.getProductById(PRODUCT_ID, { publicOnly: true }), NotFoundError);
      await assert.rejects(productsService.getProductById(PRODUCT_ID), NotFoundError);
    });

    it('serves an approved product to customers', async () => {
      ENV.NODE_ENV = 'production';
      productsRepository.findById = (async () => productRecord()) as any;
      const res = await getProductRoute(new NextRequest(`https://abps.example.com/api/products/${PRODUCT_ID}`), {
        params: Promise.resolve({ id: PRODUCT_ID }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.id, PRODUCT_ID);
    });

    it('lets staff open a product awaiting approval via the staff view', async () => {
      ENV.NODE_ENV = 'test';
      productsRepository.findById = (async () => productRecord({ isAbpsApproved: false })) as any;
      const res = await getProductRoute(
        new NextRequest(`https://abps.example.com/api/products/${PRODUCT_ID}?scope=admin`, {
          headers: { 'x-user-id': 'wh-1', 'x-user-role': 'warehouse', 'x-user-email': 'w@example.com' },
        }),
        { params: Promise.resolve({ id: PRODUCT_ID }) }
      );
      assert.equal(res.status, 200);
    });
  });

  describe('Category visibility', () => {
    it('public category listing is forced to active categories', async () => {
      ENV.NODE_ENV = 'production';
      let captured: any;
      categoriesRepository.findMany = (async (filters: any) => {
        captured = filters;
        return { data: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 } };
      }) as any;
      const res = await listCategoriesRoute(new NextRequest('https://abps.example.com/api/categories?isActive=false'));
      assert.equal(res.status, 200);
      assert.equal(captured.isActive, true);
    });

    it('inactive categories are not retrievable publicly', async () => {
      categoriesRepository.findById = (async () => ({ id: CATEGORY_ID, name: 'Old', isActive: false })) as any;
      await assert.rejects(categoriesService.getCategoryById(CATEGORY_ID, { publicOnly: true }), NotFoundError);
      const staffView = await categoriesService.getCategoryById(CATEGORY_ID);
      assert.equal(staffView.id, CATEGORY_ID);
    });
  });

  describe('Ordering hidden products', () => {
    it('rejects orders for unapproved products', async () => {
      productsRepository.findById = (async () => productRecord({ isAbpsApproved: false })) as any;
      await assert.rejects(
        ordersService.createOrder({
          userId: 'cust-1',
          paymentMethod: 'cod',
          items: [{ productId: PRODUCT_ID, quantity: 1 }],
          shippingAddress: {
            recipientName: 'A',
            recipientPhone: '9876543210',
            addressLine1: 'Line 1',
            city: 'Hyderabad',
            state: 'Telangana',
            pincode: '500001',
          },
        } as any),
        (err: unknown) => err instanceof BusinessRuleError && /not available for purchase/.test((err as Error).message)
      );
    });
  });

  describe('Demo fixture isolation (client)', () => {
    it('demo fixtures are only allowed in development and test', () => {
      assert.equal(canUseDemoFixtures('production'), false);
      assert.equal(canUseDemoFixtures(undefined), false);
      assert.equal(canUseDemoFixtures('staging'), false);
      assert.equal(canUseDemoFixtures('development'), true);
      assert.equal(canUseDemoFixtures('test'), true);
    });

    it('a failed production request yields an error state, never fixture products', () => {
      const state = resolveCatalogLoad({ ok: false, error: 'Request failed (500)' }, MOCK_PRODUCTS, false);
      assert.deepEqual(state.items, []);
      assert.equal(state.error, 'Request failed (500)');
      assert.equal(state.isDemoData, false);
    });

    it('an empty production catalogue is empty (no error, no fixtures)', () => {
      const state = resolveCatalogLoad({ ok: true, items: [] }, MOCK_PRODUCTS, false);
      assert.deepEqual(state.items, []);
      assert.equal(state.error, null);
      assert.equal(state.isDemoData, false);
    });

    it('live data is never mixed with or replaced by fixtures', () => {
      const live = [mapApiProductToFrontend(productRecord())];
      const state = resolveCatalogLoad({ ok: true, items: live }, MOCK_PRODUCTS, true);
      assert.deepEqual(state.items, live);
      assert.equal(state.isDemoData, false);
    });

    it('in development, fixtures are shown but flagged as demo data and the error is kept', () => {
      const state = resolveCatalogLoad({ ok: false, error: 'down' }, MOCK_PRODUCTS, true);
      assert.equal(state.items.length, MOCK_PRODUCTS.length);
      assert.equal(state.isDemoData, true);
      assert.equal(state.error, 'down');
    });
  });

  describe('Mutation results (client)', () => {
    const jsonResponse = (status: number, body: unknown) =>
      (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

    it('a validation failure is reported as a failed save with the server message', async () => {
      const res = await requestCatalogApi(
        '/api/products',
        { method: 'POST' },
        jsonResponse(400, { success: false, error: { message: 'Validation failed', code: 'VALIDATION_ERROR' } })
      );
      assert.deepEqual(res, { ok: false, error: 'Validation failed', status: 400 });
    });

    it('a network failure is reported as a failed save', async () => {
      const failingFetch = (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      const res = await requestCatalogApi('/api/products', { method: 'POST' }, failingFetch);
      assert.equal(res.ok, false);
    });

    it('a 2xx response with success:false is not treated as success', async () => {
      const res = await requestCatalogApi('/api/x', undefined, jsonResponse(200, { success: false, error: { message: 'nope' } }));
      assert.equal(res.ok, false);
    });

    it('a successful save returns the authoritative stored record', async () => {
      const stored = productRecord({ sku: 'NCERT-MTH-10-STORED' });
      const res = await requestCatalogApi('/api/products', { method: 'POST' }, jsonResponse(201, { success: true, data: stored }));
      assert.equal(res.ok, true);
      if (res.ok) {
        const product = mapApiProductToFrontend(res.data);
        assert.equal(product.id, PRODUCT_ID);
        assert.equal(product.sku, 'NCERT-MTH-10-STORED');
      }
    });

    it('the placeholder cover image is not sent to the API (it would fail URL validation)', () => {
      const payload = buildCreateProductPayload({
        title: 'T', isbn: '9788174504852', sku: 'sku-1', publisher: 'P', author: 'A', edition: 'E',
        academicYear: '2026-27', grade: 'Class 10' as any, subject: 'Mathematics' as any, category: 'Textbooks',
        categoryId: CATEGORY_ID, mrp: 10, sellingPrice: 9, bulkDiscountPercent: 0, bulkThreshold: 0,
        description: '', coverImage: '/file.svg', language: 'English',
      });
      assert.equal(payload.coverImageUrl, undefined);
      assert.equal(payload.sku, 'SKU-1');
    });
  });
});
