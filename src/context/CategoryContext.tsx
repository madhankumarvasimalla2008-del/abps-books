'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { usePathname } from 'next/navigation';
import { Category, GradeLevel } from '@/types';
import { MOCK_CATEGORIES } from '@/data/mockData';
import {
  CatalogLoadState,
  canUseDemoFixtures,
  requestCatalogApi,
  resolveCatalogLoad,
  toList,
} from '@/lib/catalog-client';

export interface CreateCategoryInput {
  name: string;
  slug?: string;
  description: string;
  gradeLevels?: GradeLevel[];
  iconName?: string;
}

export interface UpdateCategoryInput {
  name?: string;
  slug?: string;
  description?: string;
  gradeLevels?: GradeLevel[];
  iconName?: string;
}

export interface CategoryOperationResult {
  success: boolean;
  category?: Category;
  error?: string;
}

interface CategoryContextType {
  categories: Category[];
  getCategory: (id: string) => Category | undefined;
  getCategoryBySlug: (slug: string) => Category | undefined;
  addCategory: (input: CreateCategoryInput) => Promise<CategoryOperationResult>;
  updateCategory: (id: string, updates: UpdateCategoryInput) => Promise<CategoryOperationResult>;
  deleteCategory: (id: string, isReferenced?: boolean) => Promise<CategoryOperationResult>;
  isInitialized: boolean;
  isLoading: boolean;
  error: string | null;
  /** True only when development fixtures are being shown instead of live data. */
  isDemoData: boolean;
  refreshCategories: () => Promise<void>;
  resetToDefaults: () => void;
}

const CategoryContext = createContext<CategoryContextType | undefined>(undefined);

/** Category fields as returned by /api/categories. */
export interface ApiCategory {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  bookCount?: number | null;
  gradeLevels?: string[] | null;
  iconName?: string | null;
}

export function mapApiCategoryToFrontend(raw: unknown): Category {
  // API JSON boundary: the payload is trusted to follow the documented /api/categories shape.
  const item = raw as ApiCategory;
  return {
    id: item.id,
    name: item.name,
    slug: item.slug,
    description: item.description || '',
    bookCount: item.bookCount ?? 0,
    gradeLevels: (item.gradeLevels || []) as GradeLevel[],
    iconName: item.iconName || undefined,
  };
}

const DEMO_READ_ONLY_ERROR =
  'The demo catalogue is read-only. Connect the database to create or edit categories.';

async function fetchCategoryList(scopeQuery: string): Promise<CatalogLoadState<Category>> {
  const res = await requestCatalogApi(`/api/categories?pageSize=100${scopeQuery}`, {
    cache: 'no-store',
  });
  if (!res.ok) {
    console.warn('Category request failed:', res.error);
  }
  return resolveCatalogLoad<Category>(
    res.ok ? { ok: true, items: toList(res.data).map(mapApiCategoryToFrontend) } : res,
    MOCK_CATEGORIES,
    canUseDemoFixtures()
  );
}

export function CategoryProvider({ children }: { children: React.ReactNode }) {
  // Admin screens request the staff view (includes inactive categories).
  const pathname = usePathname();
  const scopeQuery = pathname?.startsWith('/admin') ? '&scope=admin' : '';

  const [categories, setCategories] = useState<Category[]>([]);
  const [isInitialized, setIsInitialized] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isDemoData, setIsDemoData] = useState(false);

  const applyCategoryLoad = useCallback((state: CatalogLoadState<Category>) => {
    setCategories(state.items);
    setError(state.error);
    setIsDemoData(state.isDemoData);
    setIsLoading(false);
    setIsInitialized(true);
  }, []);

  const fetchCategories = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    applyCategoryLoad(await fetchCategoryList(scopeQuery));
  }, [scopeQuery, applyCategoryLoad]);

  // When the catalogue scope changes, mark the reload as started during render; fetch in the effect.
  const [loadedScope, setLoadedScope] = useState(scopeQuery);
  if (scopeQuery !== loadedScope) {
    setLoadedScope(scopeQuery);
    setIsLoading(true);
    setError(null);
  }
  useEffect(() => {
    fetchCategoryList(scopeQuery).then(applyCategoryLoad);
  }, [scopeQuery, applyCategoryLoad]);

  const getCategory = useCallback(
    (id: string): Category | undefined => {
      return categories.find((c) => c.id === id);
    },
    [categories]
  );

  const getCategoryBySlug = useCallback(
    (slug: string): Category | undefined => {
      const normalized = slug.trim().toLowerCase();
      return categories.find((c) => c.slug.toLowerCase() === normalized);
    },
    [categories]
  );

  const generateSlug = (name: string): string => {
    return name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  };

  const addCategory = useCallback(
    async (input: CreateCategoryInput): Promise<CategoryOperationResult> => {
      const trimmedName = input.name.trim();
      if (!trimmedName) {
        return { success: false, error: 'Category name is required.' };
      }

      // Check duplicate name
      const duplicateName = categories.some(
        (c) => c.name.toLowerCase() === trimmedName.toLowerCase()
      );
      if (duplicateName) {
        return {
          success: false,
          error: `A category with the name "${trimmedName}" already exists.`,
        };
      }

      const slug = (input.slug?.trim() || generateSlug(trimmedName)) || `cat-${Date.now()}`;
      const duplicateSlug = categories.some(
        (c) => c.slug.toLowerCase() === slug.toLowerCase()
      );
      if (duplicateSlug) {
        return {
          success: false,
          error: `A category with the slug "${slug}" already exists.`,
        };
      }

      if (isDemoData) return { success: false, error: DEMO_READ_ONLY_ERROR };
      const res = await requestCatalogApi('/api/categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          slug,
          description: input.description.trim(),
          gradeLevels: input.gradeLevels || [],
          isActive: true,
        }),
      });
      if (!res.ok) return { success: false, error: res.error };
      const saved = mapApiCategoryToFrontend(res.data);
      setCategories((prev) => [...prev, saved]);
      return { success: true, category: saved };
    },
    [categories, isDemoData]
  );

  const updateCategory = useCallback(
    async (id: string, updates: UpdateCategoryInput): Promise<CategoryOperationResult> => {
      const existing = categories.find((c) => c.id === id);
      if (!existing) {
        return { success: false, error: 'Category not found.' };
      }

      const trimmedName = updates.name !== undefined ? updates.name.trim() : existing.name;
      if (!trimmedName) {
        return { success: false, error: 'Category name cannot be empty.' };
      }

      const duplicateName = categories.some(
        (c) => c.id !== id && c.name.toLowerCase() === trimmedName.toLowerCase()
      );
      if (duplicateName) {
        return {
          success: false,
          error: `Another category with the name "${trimmedName}" already exists.`,
        };
      }

      const slug =
        updates.slug !== undefined
          ? updates.slug.trim() || generateSlug(trimmedName)
          : existing.slug;

      const duplicateSlug = categories.some(
        (c) => c.id !== id && c.slug.toLowerCase() === slug.toLowerCase()
      );
      if (duplicateSlug) {
        return {
          success: false,
          error: `Another category with the slug "${slug}" already exists.`,
        };
      }

      if (isDemoData) return { success: false, error: DEMO_READ_ONLY_ERROR };
      const res = await requestCatalogApi(`/api/categories/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          slug,
          description: updates.description !== undefined ? updates.description.trim() : undefined,
          gradeLevels: updates.gradeLevels,
        }),
      });
      if (!res.ok) return { success: false, error: res.error };
      const saved = { ...mapApiCategoryToFrontend(res.data), bookCount: existing.bookCount };
      setCategories((prev) => prev.map((item) => (item.id === id ? saved : item)));
      return { success: true, category: saved };
    },
    [categories, isDemoData]
  );

  const deleteCategory = useCallback(
    async (id: string, isReferenced?: boolean): Promise<CategoryOperationResult> => {
      if (isReferenced) {
        return {
          success: false,
          error: 'Cannot delete category with active product references. Please reassign products first.',
        };
      }

      const exists = categories.some((c) => c.id === id);
      if (!exists) {
        return { success: false, error: 'Category not found.' };
      }

      if (isDemoData) return { success: false, error: DEMO_READ_ONLY_ERROR };
      const res = await requestCatalogApi(`/api/categories/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) return { success: false, error: res.error };
      setCategories((prev) => prev.filter((c) => c.id !== id));
      return { success: true };
    },
    [categories, isDemoData]
  );

  const resetToDefaults = useCallback(() => {
    fetchCategories();
  }, [fetchCategories]);

  return (
    <CategoryContext.Provider
      value={{
        categories,
        getCategory,
        getCategoryBySlug,
        addCategory,
        updateCategory,
        deleteCategory,
        isInitialized,
        isLoading,
        error,
        isDemoData,
        refreshCategories: fetchCategories,
        resetToDefaults,
      }}
    >
      {children}
    </CategoryContext.Provider>
  );
}

export function useCategories(): CategoryContextType {
  const context = useContext(CategoryContext);
  if (!context) {
    throw new Error('useCategories must be used within a CategoryProvider');
  }
  return context;
}
