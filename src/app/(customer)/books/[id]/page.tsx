'use client';

import React, { use, Suspense, useEffect, useState } from 'react';
import { Product } from '@/types';
import { useProducts } from '@/context/ProductContext';
import { Breadcrumbs } from '@/components/ui/Breadcrumbs';
import { ProductGallery } from '@/components/customer/product/ProductGallery';
import { ProductMeta } from '@/components/customer/product/ProductMeta';
import { ProductPurchaseCard } from '@/components/customer/product/ProductPurchaseCard';
import { ProductInfo } from '@/components/customer/product/ProductInfo';
import { RelatedProducts } from '@/components/customer/product/RelatedProducts';
import { ProductNotFound } from '@/components/customer/product/ProductNotFound';
import { ProductSkeleton } from '@/components/customer/product/ProductSkeleton';
import { DemoCatalogNotice } from '@/components/customer/DemoCatalogNotice';

interface BookDetailPageProps {
  params: Promise<{ id: string }>;
}

function BookDetailContent({ paramsPromise }: { paramsPromise: Promise<{ id: string }> }) {
  const resolvedParams = use(paramsPromise);
  const productId = resolvedParams.id;
  const { getProduct, products, fetchProduct, isInitialized } = useProducts();
  const listed = getProduct(productId);

  // Direct links may point at a product outside the loaded list page; load it from the API,
  // which applies the same customer visibility rules (hidden products return 404).
  const [fetched, setFetched] = useState<{
    id: string;
    product: Product | null;
    error: string | null;
    notFound: boolean;
  } | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const needsFetch = isInitialized && !listed;

  useEffect(() => {
    if (!needsFetch) return;
    let cancelled = false;
    fetchProduct(productId).then((res) => {
      if (cancelled) return;
      setFetched(
        res.ok
          ? { id: productId, product: res.data, error: null, notFound: false }
          : { id: productId, product: null, error: res.error, notFound: res.status === 404 }
      );
    });
    return () => {
      cancelled = true;
    };
  }, [needsFetch, productId, fetchProduct, retryKey]);

  const current = fetched?.id === productId ? fetched : null;
  const product = listed ?? current?.product ?? undefined;

  if (!product) {
    if (!isInitialized || (needsFetch && !current)) {
      return <ProductSkeleton />;
    }
    if (current && current.error && !current.notFound) {
      return (
        <div className="space-y-4">
          <aside className="store-demo-notice" role="alert">
            <p>
              <strong>This book could not be loaded.</strong> {current.error}{' '}
              <button
                type="button"
                className="underline font-semibold"
                onClick={() => {
                  setFetched(null);
                  setRetryKey((k) => k + 1);
                }}
              >
                Retry
              </button>
            </p>
          </aside>
        </div>
      );
    }
    return <ProductNotFound productId={productId} />;
  }

  return (
    <div className="space-y-8">
      <DemoCatalogNotice />
      {/* Accessible Navigation Breadcrumb */}
      <Breadcrumbs
        items={[
          { label: 'Books', href: '/books' },
          { label: product.grade, href: `/books?grade=${encodeURIComponent(product.grade)}` },
          {
            label: product.subject,
            href: `/books?grade=${encodeURIComponent(product.grade)}&subject=${encodeURIComponent(product.subject)}`,
          },
          { label: product.title },
        ]}
      />

      {/* Main Product Overview: Gallery (Left) + Meta & Purchase (Right) */}
      <div className="store-product-detail">
        <div className="store-product-overview">
          {/* Left Column: Visual Book Cover & Gallery */}
          <div className="flex flex-col items-center min-w-0">
            <ProductGallery product={product} />
          </div>

          {/* Right Column: Title, Metadata, Pricing, Quantity & Add to Cart */}
          <div className="flex flex-col justify-between space-y-6 min-w-0">
            <ProductMeta product={product} />
            <ProductPurchaseCard product={product} />
          </div>
        </div>
      </div>

      {/* Detailed Technical Specifications & Curriculum Scope */}
      <ProductInfo product={product} />

      {/* Related Curriculum Books */}
      <RelatedProducts currentProduct={product} allProducts={products} />
    </div>
  );
}

export default function BookDetailPage({ params }: BookDetailPageProps) {
  return (
    <Suspense fallback={<ProductSkeleton />}>
      <BookDetailContent paramsPromise={params} />
    </Suspense>
  );
}
