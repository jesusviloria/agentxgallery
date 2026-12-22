export type MediaVariant = "thumb" | "preview";

export interface KVStoreLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
  delete(request: Request | string): Promise<boolean>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface WorkerEnv {
  B2_ENDPOINT: string;
  B2_REGION: string;
  B2_BUCKET: string;
  B2_KEY_ID: string;
  B2_APP_KEY: string;
  CDN_VERIFY_PUBLIC_KEY: string;
  CDN_VERIFY_PUBLIC_KEY_PREV?: string;
  CDN_ADMIN_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  CACHE_TTL_SECONDS?: string;
  TOKEN_AUDIENCE?: string;
  TOKEN_ISSUER?: string;
  REQUIRE_REVOCATIONS_KV?: string;
  REVOCATIONS_KV?: KVStoreLike;
}

export interface MediaTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  tid: string;
  gid: string;
  pid: string;
  var: MediaVariant;
  ver: string;
  tv: number;
  iat: number;
  exp: number;
}

export interface ParsedMediaRoute {
  galleryId: string;
  photoId: string;
  variant: MediaVariant;
}

export type CacheStatus = "HIT" | "MISS" | "BYPASS";

export interface MediaRequestMetric {
  event: "cdn_media_request";
  cache_status: CacheStatus;
  variant: string;
  status: number;
  bytes_served: number;
  bytes_from_b2: number;
  b2_requests: number;
  b2_status: number | null;
  auth_error: string | null;
  duration_ms: number;
}
