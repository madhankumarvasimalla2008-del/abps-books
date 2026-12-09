/**
 * Framework-free helpers shared by the catalogue contexts (ProductContext, CategoryContext).
 * Kept pure so the production/demo-data and error-handling rules can be unit tested.
 */

/**
 * Demo fixtures (src/data/mockData.ts) may only be shown in an explicit allowlist of
 * non-production environments. Anything else — production, or an unset/unknown NODE_ENV —
 * never sees fixture data.
 */
export function canUseDemoFixtures(nodeEnv: string | undefined = process.env.NODE_ENV): boolean {
  return nodeEnv === 'development' || nodeEnv === 'test';
}

export type CatalogFetchResult<T> = { ok: true; items: T[] } | { ok: false; error: string };

export interface CatalogLoadState<T> {
  items: T[];
  error: string | null;
  isDemoData: boolean;
}

/**
 * Decides what the UI shows after a catalogue fetch:
 * - success with data  → live data
 * - success, empty     → empty catalogue (demo fixtures only where explicitly allowed)
 * - failure            → error state with no data (demo fixtures only where explicitly allowed)
 * A failed request is never presented as an empty catalogue, and never silently as real data.
 */
export function resolveCatalogLoad<T>(
  result: CatalogFetchResult<T>,
  fixtures: T[],
  allowDemo: boolean
): CatalogLoadState<T> {
  if (result.ok && result.items.length > 0) {
    return { items: result.items, error: null, isDemoData: false };
  }
  const error = result.ok ? null : result.error;
  if (allowDemo) {
    return { items: fixtures, error, isDemoData: true };
  }
  return { items: [], error, isDemoData: false };
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number };

/**
 * Performs a JSON request against the app API and normalises the `{ success, data, error }`
 * envelope. Network failures, non-2xx responses and `success: false` all become `ok: false`.
 */
export async function requestCatalogApi<T = unknown>(
  url: string,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network request failed' };
  }

  type Envelope = {
    success?: boolean;
    data?: unknown;
    error?: { message?: string; details?: Array<{ message?: string }> };
  };
  let body: Envelope | null = null;
  try {
    body = (await res.json()) as Envelope;
  } catch {
    // Non-JSON body; handled below.
  }

  if (!res.ok || body?.success === false) {
    const message =
      body?.error?.message ||
      (Array.isArray(body?.error?.details) && body.error.details[0]?.message) ||
      `Request failed (${res.status})`;
    return { ok: false, error: message, status: res.status };
  }

  return { ok: true, data: (body?.data ?? body) as T };
}

/** Extracts a list from a paginated API payload. */
export function toList(data: unknown): unknown[] {
  return Array.isArray(data) ? data : [];
}
