'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { usePathname } from 'next/navigation';
import { Product, GradeLevel, Subject } from '@/types';
import { MOCK_PRODUCTS } from '@/data/mockData';
import {
  ApiResult,
  CatalogLoadState,
  canUseDemoFixtures,
  requestCatalogApi,
  resolveCatalogLoad,
  toList,
} from '@/lib/catalog-client';

export interface CreateProductInput {
  title: string;
  isbn: string;
  sku: string;
  publisher: string;
  author: string;
  edition: string;
  academicYear: string;
  grade: GradeLevel;
  subject: Subject;
  category: string;
  categoryId?: string;
  mrp: number;
  sellingPrice: number;
  bulkDiscountPercent: number;
  bulkThreshold: number;
  description: string;
  coverImage?: string;
  coverImageUrl?: string;
  language: string;
  pages?: number;
  weightGrams?: number;
  featured?: boolean;
  isFeatured?: boolean;
  status?: 'in_stock' | 'low_stock' | 'out_of_stock' | 'discontinued';
  abpsApproved?: boolean;
  isAbpsApproved?: boolean;
}

export interface UpdateProductInput extends Partial<CreateProductInput> {
  stockQuantity?: number;
  reservedQuantity?: number;
  lowStockThreshold?: number;
}

export interface ProductMutationResult {
  success: boolean;
  product?: Product;
  error?: string;
}

interface ProductContextType {
  products: Product[];
  getProduct: (id: string) => Product | undefined;
  /** Loads a single product from the API (used when it is not in the loaded list). */
  fetchProduct: (id: string) => Promise<ApiResult<Product>>;
  addProduct: (input: CreateProductInput) => Promise<ProductMutationResult>;
  updateProduct: (id: string, updates: UpdateProductInput) => Promise<ProductMutationResult>;
  toggleProductStatus: (id: string) => Promise<ProductMutationResult>;
  deleteProduct: (id: string) => Promise<ProductMutationResult>;
  isInitialized: boolean;
  isLoading: boolean;
  error: string | null;
  /** True only when development fixtures are being shown instead of live data. */
  isDemoData: boolean;
  refreshProducts: () => Promise<void>;
  resetToDefaults: () => void;
}

const ProductContext = createContext<ProductContextType | undefined>(undefined);

/** Product fields as returned by /api/products (numeric columns may arrive as strings). */
export interface ApiProduct {
  id: string;
  title: string;
  isbn: string;
  sku: string;
  publisher: string;
  author?: string | null;
  edition?: string | null;
  academicYear?: string | null;
  grade?: string | null;
  subject?: string | null;
  categoryName?: string | null;
  category?: string | null;
  categoryId?: string | null;
  mrp?: number | string | null;
  sellingPrice?: number | string | null;
  bulkDiscountPercent?: number | string | null;
  bulkThreshold?: number | string | null;
  stockQuantity?: number | string | null;
  reservedQuantity?: number | string | null;
  lowStockThreshold?: number | string | null;
  description?: string | null;
  coverImageUrl?: string | null;
  coverImage?: string | null;
  language?: string | null;
  pages?: number | string | null;
  weightGrams?: number | string | null;
  isFeatured?: boolean | null;
  featured?: boolean | null;
  status?: Product['status'] | null;
  isAbpsApproved?: boolean | null;
  abpsApproved?: boolean | null;
}

export function mapApiProductToFrontend(raw: unknown): Product {
  // API JSON boundary: the payload is trusted to follow the documented /api/products shape.
  const item = raw as ApiProduct;
  return {
    id: item.id,
    title: item.title,
    isbn: item.isbn,
    sku: item.sku,
    publisher: item.publisher,
    author: item.author || 'Editorial Board',
    edition: item.edition || '2026 Revised',
    academicYear: item.academicYear || '2026-27',
    grade: item.grade as GradeLevel,
    subject: item.subject as Subject,
    category: item.categoryName || item.category || 'Textbooks',
    categoryId: item.categoryId || '',
    mrp: typeof item.mrp === 'string' ? parseFloat(item.mrp) : Number(item.mrp || 0),
    sellingPrice:
      typeof item.sellingPrice === 'string'
        ? parseFloat(item.sellingPrice)
        : Number(item.sellingPrice || 0),
    bulkDiscountPercent:
      typeof item.bulkDiscountPercent === 'string'
        ? parseFloat(item.bulkDiscountPercent)
        : Number(item.bulkDiscountPercent || 0),
    bulkThreshold: Number(item.bulkThreshold || 0),
    stockQuantity: Number(item.stockQuantity || 0),
    reservedQuantity: Number(item.reservedQuantity || 0),
    lowStockThreshold: Number(item.lowStockThreshold || 50),
    description: item.description || '',
    coverImage: item.coverImageUrl || item.coverImage || '/file.svg',
    language: item.language || 'English',
    pages: item.pages ? Number(item.pages) : 250,
    weightGrams: item.weightGrams ? Number(item.weightGrams) : 400,
    featured: item.isFeatured ?? item.featured ?? false,
    status: item.status || 'in_stock',
    abpsApproved: item.isAbpsApproved ?? item.abpsApproved ?? true,
  };
}

const DEMO_READ_ONLY_ERROR =
  'The demo catalogue is read-only. Connect the database to create or edit products.';

/** Placeholder cover used by the admin form; never sent to the API (it is not a URL). */
const PLACEHOLDER_COVER = '/file.svg';

export function buildCreateProductPayload(input: CreateProductInput): Record<string, unknown> {
  const cover = input.coverImageUrl || input.coverImage;
  return {
    title: input.title.trim(),
    isbn: input.isbn.trim(),
    sku: input.sku.trim().toUpperCase(),
    categoryId: input.categoryId,
    publisher: input.publisher.trim(),
    author: input.author.trim() || 'Editorial Board',
    edition: input.edition.trim() || '2026 Revised',
    academicYear: input.academicYear.trim() || '2026-27',
    grade: input.grade,
    subject: input.subject,
    description: input.description.trim(),
    coverImageUrl: cover && cover !== PLACEHOLDER_COVER ? cover : undefined,
    language: input.language || 'English',
    pages: input.pages ? Number(input.pages) : undefined,
    weightGrams: input.weightGrams ? Number(input.weightGrams) : undefined,
    mrp: Number(input.mrp),
    sellingPrice: Number(input.sellingPrice),
    bulkDiscountPercent: Number(input.bulkDiscountPercent || 0),
    bulkThreshold: Number(input.bulkThreshold || 25),
    isFeatured: input.isFeatured ?? input.featured ?? false,
    isAbpsApproved: input.isAbpsApproved ?? input.abpsApproved ?? true,
    status: input.status || 'in_stock',
  };
}

export function buildUpdateProductPayload(updates: UpdateProductInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (updates.title !== undefined) payload.title = updates.title;
  if (updates.isbn !== undefined) payload.isbn = updates.isbn;
  if (updates.sku !== undefined) payload.sku = updates.sku;
  if (updates.publisher !== undefined) payload.publisher = updates.publisher;
  if (updates.author !== undefined) payload.author = updates.author;
  if (updates.edition !== undefined) payload.edition = updates.edition;
  if (updates.academicYear !== undefined) payload.academicYear = updates.academicYear;
  if (updates.grade !== undefined) payload.grade = updates.grade;
  if (updates.subject !== undefined) payload.subject = updates.subject;
  if (updates.categoryId !== undefined) payload.categoryId = updates.categoryId;
  if (updates.mrp !== undefined) payload.mrp = Number(updates.mrp);
  if (updates.sellingPrice !== undefined) payload.sellingPrice = Number(updates.sellingPrice);
  if (updates.bulkDiscountPercent !== undefined)
    payload.bulkDiscountPercent = Number(updates.bulkDiscountPercent);
  if (updates.bulkThreshold !== undefined) payload.bulkThreshold = Number(updates.bulkThreshold);
  if (updates.description !== undefined) payload.description = updates.description;
  const cover = updates.coverImageUrl || updates.coverImage;
  if (cover && cover !== PLACEHOLDER_COVER) payload.coverImageUrl = cover;
  if (updates.language !== undefined) payload.language = updates.language;
  if (updates.pages !== undefined) payload.pages = Number(updates.pages);
  if (updates.weightGrams !== undefined) payload.weightGrams = Number(updates.weightGrams);
  if (updates.featured !== undefined || updates.isFeatured !== undefined) {
    payload.isFeatured = updates.isFeatured ?? updates.featured;
  }
  if (updates.abpsApproved !== undefined || updates.isAbpsApproved !== undefined) {
    payload.isAbpsApproved = updates.isAbpsApproved ?? updates.abpsApproved;
  }
  if (updates.status !== undefined) payload.status = updates.status;
  return payload;
}

async function fetchProductList(scopeQuery: string): Promise<CatalogLoadState<Product>> {
  const res = await requestCatalogApi(`/api/products?pageSize=100${scopeQuery}`, {
    cache: 'no-store',
  });
  if (!res.ok) {
    console.warn('Product catalogue request failed:', res.error);
  }
  return resolveCatalogLoad<Product>(
    res.ok ? { ok: true, items: toList(res.data).map(mapApiProductToFrontend) } : res,
    MOCK_PRODUCTS,
    canUseDemoFixtures()
  );
}

export function ProductProvider({ children }: { children: React.ReactNode }) {
  // Admin screens request the staff catalogue view (includes products awaiting approval);
  // every other screen gets the customer-visible catalogue.
  const pathname = usePathname();
  const scope = pathname?.startsWith('/admin') ? 'admin' : 'public';
  const scopeQuery = scope === 'admin' ? '&scope=admin' : '';

  const [products, setProducts] = useState<Product[]>([]);
  const [isInitialized, setIsInitialized] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isDemoData, setIsDemoData] = useState(false);

  const applyProductLoad = useCallback((state: CatalogLoadState<Product>) => {
    setProducts(state.items);
    setError(state.error);
    setIsDemoData(state.isDemoData);
    setIsLoading(false);
    setIsInitialized(true);
  }, []);

  const fetchProducts = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    applyProductLoad(await fetchProductList(scopeQuery));
  }, [scopeQuery, applyProductLoad]);

  // When the catalogue scope changes, mark the reload as started during render; fetch in the effect.
  const [loadedScope, setLoadedScope] = useState(scopeQuery);
  if (scopeQuery !== loadedScope) {
    setLoadedScope(scopeQuery);
    setIsLoading(true);
    setError(null);
  }
  useEffect(() => {
    fetchProductList(scopeQuery).then(applyProductLoad);
  }, [scopeQuery, applyProductLoad]);

  const getProduct = useCallback(
    (id: string): Product | undefined => {
      return products.find((p) => p.id === id);
    },
    [products]
  );

  const fetchProduct = useCallback(
    async (id: string): Promise<ApiResult<Product>> => {
      const query = scope === 'admin' ? '?scope=admin' : '';
      const res = await requestCatalogApi(`/api/products/${encodeURIComponent(id)}${query}`, {
        cache: 'no-store',
      });
      return res.ok ? { ok: true, data: mapApiProductToFrontend(res.data) } : res;
    },
    [scope]
  );

  // Mutations are server-authoritative: local state only changes after the API confirms the
  // write, and the stored record returned by the API replaces any local copy.
  const addProduct = useCallback(
    async (input: CreateProductInput): Promise<ProductMutationResult> => {
      if (isDemoData) return { success: false, error: DEMO_READ_ONLY_ERROR };
      const res = await requestCatalogApi('/api/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildCreateProductPayload(input)),
      });
      if (!res.ok) return { success: false, error: res.error };
      const saved = mapApiProductToFrontend({
        ...(res.data as object),
        categoryName: input.category,
      });
      setProducts((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)]);
      return { success: true, product: saved };
    },
    [isDemoData]
  );

  const applySavedProduct = useCallback((id: string, data: unknown): Product | undefined => {
    let saved: Product | undefined;
    setProducts((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        // PUT returns the raw row (no joined category name); keep the known name unless the
        // category itself changed, in which case the next refresh supplies it.
        saved = mapApiProductToFrontend({ categoryName: item.category, ...(data as object) });
        return saved;
      })
    );
    return saved;
  }, []);

  const updateProduct = useCallback(
    async (id: string, updates: UpdateProductInput): Promise<ProductMutationResult> => {
      if (isDemoData) return { success: false, error: DEMO_READ_ONLY_ERROR };
      const res = await requestCatalogApi(`/api/products/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildUpdateProductPayload(updates)),
      });
      if (!res.ok) return { success: false, error: res.error };
      const saved = applySavedProduct(id, res.data);
      if (updates.categoryId !== undefined) void fetchProducts();
      return { success: true, product: saved ?? mapApiProductToFrontend(res.data) };
    },
    [isDemoData, applySavedProduct, fetchProducts]
  );

  const toggleProductStatus = useCallback(
    async (id: string): Promise<ProductMutationResult> => {
      const current = products.find((p) => p.id === id);
      if (!current) return { success: false, error: 'Product not found.' };
      const status = current.status === 'discontinued' ? 'in_stock' : 'discontinued';
      return updateProduct(id, { status });
    },
    [products, updateProduct]
  );

  const deleteProduct = useCallback(
    async (id: string): Promise<ProductMutationResult> => {
      if (isDemoData) return { success: false, error: DEMO_READ_ONLY_ERROR };
      const res = await requestCatalogApi(`/api/products/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) return { success: false, error: res.error };
      setProducts((prev) => prev.filter((item) => item.id !== id));
      return { success: true };
    },
    [isDemoData]
  );

  const resetToDefaults = useCallback(() => {
    fetchProducts();
  }, [fetchProducts]);

  return (
    <ProductContext.Provider
      value={{
        products,
        getProduct,
        fetchProduct,
        addProduct,
        updateProduct,
        toggleProductStatus,
        deleteProduct,
        isInitialized,
        isLoading,
        error,
        isDemoData,
        refreshProducts: fetchProducts,
        resetToDefaults,
      }}
    >
      {children}
    </ProductContext.Provider>
  );
}

export function useProducts(): ProductContextType {
  const context = useContext(ProductContext);
  if (!context) {
    throw new Error('useProducts must be used within a ProductProvider');
  }
  return context;
}
