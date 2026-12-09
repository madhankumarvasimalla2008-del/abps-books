'use client';

import { AlertTriangle, Info } from 'lucide-react';
import { useProducts } from '@/context/ProductContext';
import { useCategories } from '@/context/CategoryContext';

/**
 * Catalogue status banner for storefront pages.
 * - Loading: short loading message (only while nothing is shown yet).
 * - Failed request: error message with a retry button — never presented as an empty catalogue.
 * - Demo fixtures (development/test only): the illustrative-data notice.
 * - Live data: renders nothing.
 */
export function DemoCatalogNotice() {
  const { products, isLoading, error, isDemoData, refreshProducts } = useProducts();
  const { error: categoryError, isDemoData: categoriesDemo, refreshCategories } = useCategories();

  const loadError = error || categoryError;

  if (loadError && !isDemoData) {
    return (
      <aside className="store-demo-notice" role="alert" aria-label="Catalogue unavailable">
        <AlertTriangle size={17} aria-hidden="true" />
        <p>
          <strong>The book catalogue could not be loaded.</strong> Please check your connection and try
          again.{' '}
          <button
            type="button"
            className="underline font-semibold"
            onClick={() => {
              if (error) void refreshProducts();
              if (categoryError) void refreshCategories();
            }}
          >
            Retry
          </button>
        </p>
      </aside>
    );
  }

  if (isLoading && products.length === 0) {
    return (
      <p className="text-xs text-[#61717B]" role="status" aria-live="polite">
        Loading book catalogue…
      </p>
    );
  }

  if (isDemoData || categoriesDemo) {
    return (
      <aside className="store-demo-notice" aria-label="Demo catalog notice">
        <Info size={17} aria-hidden="true" />
        <p>
          <strong>Demo catalog.</strong> Titles, ISBNs, prices, discounts and availability are illustrative for presentation only and are not live purchasing data.
        </p>
      </aside>
    );
  }

  return null;
}
