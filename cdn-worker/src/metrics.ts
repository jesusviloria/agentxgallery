import type { MediaRequestMetric } from "./types.ts";

export interface RollingMetrics {
  requests_total: number;
  cache_hits: number;
  cache_misses: number;
  cache_bypasses: number;
  bytes_served_cdn: number;
  bytes_from_b2: number;
  b2_requests: number;
  b2_errors: number;
  auth_errors: number;
  by_variant: {
    thumb: { hits: number; misses: number };
    preview: { hits: number; misses: number };
  };
}

export function createMetricsStore(): RollingMetrics {
  return {
    requests_total: 0,
    cache_hits: 0,
    cache_misses: 0,
    cache_bypasses: 0,
    bytes_served_cdn: 0,
    bytes_from_b2: 0,
    b2_requests: 0,
    b2_errors: 0,
    auth_errors: 0,
    by_variant: {
      thumb: { hits: 0, misses: 0 },
      preview: { hits: 0, misses: 0 },
    },
  };
}

export function recordMetric(store: RollingMetrics, metric: MediaRequestMetric, emitLog = true): void {
  store.requests_total += 1;
  if (metric.cache_status === "HIT") {
    store.cache_hits += 1;
    store.bytes_served_cdn += metric.bytes_served;
    if (metric.variant === "thumb" || metric.variant === "preview") {
      store.by_variant[metric.variant].hits += 1;
    }
  } else if (metric.cache_status === "MISS") {
    store.cache_misses += 1;
    if (metric.variant === "thumb" || metric.variant === "preview") {
      store.by_variant[metric.variant].misses += 1;
    }
  } else {
    store.cache_bypasses += 1;
  }

  store.bytes_from_b2 += metric.bytes_from_b2;
  store.b2_requests += metric.b2_requests;
  if (metric.b2_status !== null && metric.b2_status >= 400) {
    store.b2_errors += 1;
  }
  if (metric.auth_error) {
    store.auth_errors += 1;
  }

  if (emitLog) {
    // Log JSON estructurado 100% libre de tokens, URLs firmadas o credenciales
    console.log(JSON.stringify(metric));
  }
}

export function summarizeMetrics(store: RollingMetrics) {
  const cacheableTotal = store.cache_hits + store.cache_misses;
  const hitRatioPct = cacheableTotal > 0 ? Number(((store.cache_hits / cacheableTotal) * 100).toFixed(2)) : 0;
  const b2ReductionPct = hitRatioPct;
  return {
    ...store,
    hit_ratio_pct: hitRatioPct,
    estimated_b2_download_reduction_pct: b2ReductionPct,
  };
}

export interface CostScenarioInput {
  activeGalleries: number;
  photosPerGallery: number;
  visitsPerGalleryPerMonth: number;
  avgThumbsViewedPerVisit: number;
  avgPreviewsViewedPerVisit: number;
  avgThumbKB?: number;
  avgPreviewKB?: number;
  expectedHitRatio?: number; // ej. 0.92 (92% HIT en PoP regional)
}

export function estimateMonthlyCdnCosts(input: CostScenarioInput) {
  const thumbKB = input.avgThumbKB ?? 42;
  const previewKB = input.avgPreviewKB ?? 260;
  const hitRatio = Math.max(0, Math.min(0.99, input.expectedHitRatio ?? 0.92));

  const totalVisits = input.activeGalleries * input.visitsPerGalleryPerMonth;
  const totalThumbReqs = totalVisits * Math.min(input.photosPerGallery, input.avgThumbsViewedPerVisit);
  const totalPreviewReqs = totalVisits * Math.min(input.photosPerGallery, input.avgPreviewsViewedPerVisit);
  const totalWorkerReqs = totalThumbReqs + totalPreviewReqs;

  const grossGB = (totalThumbReqs * thumbKB + totalPreviewReqs * previewKB) / (1024 * 1024);
  const b2MissReqs = Math.ceil(totalWorkerReqs * (1 - hitRatio));
  const b2EgressGB = grossGB * (1 - hitRatio);

  // Referencia de precios públicos estándar (USD/mes):
  // - Cloudflare Workers Free: 100,000 req/día (~3M/mes); Paid $5/mes incluye 10M req/mes + $0.30/M extra
  // - Backblaze B2 Pay-As-You-Go: $0.006/GB almacenado, egress gratis hasta 3x almacenamiento, luego $0.01/GB; Class B $0.004/10k
  const cfWorkersCostUsd =
    totalWorkerReqs <= 3_000_000
      ? 0
      : 5 + Math.max(0, (totalWorkerReqs - 10_000_000) / 1_000_000) * 0.3;
  const b2ClassBCostUsd = Math.max(0, ((b2MissReqs - 75_000) / 10_000) * 0.004);
  const b2EgressWithoutCdnUsd = grossGB * 0.01;
  const b2EgressWithCdnUsd = b2EgressGB * 0.01;

  return {
    total_worker_requests_month: totalWorkerReqs,
    expected_hit_ratio_pct: Number((hitRatio * 100).toFixed(1)),
    b2_requests_without_cdn: totalWorkerReqs,
    b2_requests_with_cdn: b2MissReqs,
    b2_egress_gb_without_cdn: Number(grossGB.toFixed(2)),
    b2_egress_gb_with_cdn: Number(b2EgressGB.toFixed(2)),
    estimated_cf_workers_usd: Number(cfWorkersCostUsd.toFixed(2)),
    estimated_b2_egress_without_cdn_usd: Number(b2EgressWithoutCdnUsd.toFixed(2)),
    estimated_b2_egress_with_cdn_usd: Number(b2EgressWithCdnUsd.toFixed(2)),
    estimated_b2_class_b_usd: Number(b2ClassBCostUsd.toFixed(3)),
  };
}
