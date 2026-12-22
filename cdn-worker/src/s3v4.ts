import type { MediaTokenClaims, WorkerEnv } from "./types.ts";

const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(data: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return toHex(buf);
}

async function hmacSha256(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(msg));
}

function encodeS3Path(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Construye de forma determinista la ruta de objeto B2 EXCLUSIVAMENTE a partir de
 * los claims verificados (tid, gid, pid, var). Nunca acepta rutas arbitrarias del cliente
 * ni permite acceder a la carpeta `originals/`.
 */
export function buildDeterministicB2ObjectKey(claims: MediaTokenClaims): string {
  const folder = claims.var === "thumb" ? "thumbs" : "previews";
  return `tenants/${claims.tid}/galleries/${claims.gid}/${folder}/${claims.pid}.webp`;
}

export async function signB2GetRequest(
  env: WorkerEnv,
  objectKey: string,
  now: Date = new Date()
): Promise<Request> {
  const endpoint = env.B2_ENDPOINT.replace(/\/$/, "");
  const endpointUrl = new URL(endpoint);
  const host = endpointUrl.host;
  const canonicalUri = encodeS3Path(`/${env.B2_BUCKET}/${objectKey}`);
  const fullUrl = `${endpointUrl.protocol}//${host}${canonicalUri}`;

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = env.B2_REGION || "us-east-005";
  const service = "s3";

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

  const canonicalRequest = [
    "GET",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    EMPTY_PAYLOAD_SHA256,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${env.B2_APP_KEY}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${env.B2_KEY_ID}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return new Request(fullUrl, {
    method: "GET",
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
      Authorization: authorization,
    },
  });
}
