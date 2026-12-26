import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { V1RuntimeBindings } from "@/lib/v1/runtime/cloudflare";

export const FILE_PURPOSES = [
  "item_image",
  "expense_slip",
  "invoice",
  "receive",
] as const;

export type FilePurpose = (typeof FILE_PURPOSES)[number];

export const MAX_UPLOAD_URL_TTL_SECONDS = 120;
export const MAX_DOWNLOAD_URL_TTL_SECONDS = 60;

const SIGNING_ISSUER = "gridq-v1-r2";
const SIGNING_AUDIENCE = "gridq-v1-files";

export interface SignedUploadClaims {
  typ: "r2_put";
  wid: string;
  fid: string;
  key: string;
  pur: FilePurpose;
  max: number;
  uid: string;
}

export interface SignedDownloadClaims {
  typ: "r2_get";
  wid: string;
  fid: string;
  key: string;
  pur: FilePurpose;
  mime: string;
  name: string;
}

async function deriveSigningKey(secret: string): Promise<Uint8Array> {
  const input = new TextEncoder().encode(`gridq:v1:r2-signed-url:v1:${secret}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest);
}

function isCanonicalWorkspaceKey(key: string, workspaceId: string): boolean {
  if (!key || key.includes("..") || key.includes("\\") || key.startsWith("/")) {
    return false;
  }
  return key.startsWith(`workspaces/${workspaceId}/`);
}

function clampTtl(requested: number | undefined, maxSeconds: number): number {
  const value = requested ?? maxSeconds;
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(Math.floor(value), maxSeconds);
}

export async function createSignedUploadUrl(params: {
  bindings: V1RuntimeBindings;
  workspaceId: string;
  fileId: string;
  objectKey: string;
  purpose: FilePurpose;
  maxBytes: number;
  uploaderUserId: string;
  ttlSeconds?: number;
  nowSeconds?: number;
}): Promise<{ url: string; token: string; expiresAt: number }> {
  if (!isCanonicalWorkspaceKey(params.objectKey, params.workspaceId)) {
    throw new Error("Non-canonical R2 upload key");
  }
  const ttl = clampTtl(params.ttlSeconds, MAX_UPLOAD_URL_TTL_SECONDS);
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expSec = nowSec + ttl;
  const key = await deriveSigningKey(params.bindings.betterAuthSecret);

  const token = await new SignJWT({
    typ: "r2_put",
    wid: params.workspaceId,
    fid: params.fileId,
    key: params.objectKey,
    pur: params.purpose,
    max: params.maxBytes,
    uid: params.uploaderUserId,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(SIGNING_ISSUER)
    .setAudience(SIGNING_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt(nowSec)
    .setExpirationTime(expSec)
    .sign(key);

  const base = params.bindings.betterAuthUrl.replace(/\/+$/, "");
  return {
    url: `${base}/api/v1/files/upload/${encodeURIComponent(token)}`,
    token,
    expiresAt: expSec * 1000,
  };
}

export async function verifySignedUploadToken(
  token: string,
  bindings: V1RuntimeBindings,
  nowMs?: number
): Promise<SignedUploadClaims | null> {
  if (!token || token.length > 4096) {
    return null;
  }
  try {
    const key = await deriveSigningKey(bindings.betterAuthSecret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      issuer: SIGNING_ISSUER,
      audience: SIGNING_AUDIENCE,
      currentDate: nowMs !== undefined ? new Date(nowMs) : undefined,
      clockTolerance: 0,
    });
    if (
      payload.typ !== "r2_put" ||
      typeof payload.wid !== "string" ||
      typeof payload.fid !== "string" ||
      typeof payload.key !== "string" ||
      typeof payload.pur !== "string" ||
      typeof payload.max !== "number" ||
      typeof payload.uid !== "string" ||
      !(FILE_PURPOSES as readonly string[]).includes(payload.pur) ||
      !isCanonicalWorkspaceKey(payload.key, payload.wid)
    ) {
      return null;
    }
    return {
      typ: "r2_put",
      wid: payload.wid,
      fid: payload.fid,
      key: payload.key,
      pur: payload.pur as FilePurpose,
      max: payload.max,
      uid: payload.uid,
    };
  } catch {
    return null;
  }
}

export async function createSignedDownloadUrl(params: {
  bindings: V1RuntimeBindings;
  workspaceId: string;
  fileId: string;
  objectKey: string;
  purpose: FilePurpose;
  mime: string;
  downloadName: string;
  ttlSeconds?: number;
  nowSeconds?: number;
}): Promise<{ url: string; token: string; expiresAt: number }> {
  if (!isCanonicalWorkspaceKey(params.objectKey, params.workspaceId)) {
    throw new Error("Non-canonical R2 download key");
  }
  const ttl = clampTtl(params.ttlSeconds, MAX_DOWNLOAD_URL_TTL_SECONDS);
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expSec = nowSec + ttl;
  const key = await deriveSigningKey(params.bindings.betterAuthSecret);

  const token = await new SignJWT({
    typ: "r2_get",
    wid: params.workspaceId,
    fid: params.fileId,
    key: params.objectKey,
    pur: params.purpose,
    mime: params.mime,
    name: params.downloadName,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(SIGNING_ISSUER)
    .setAudience(SIGNING_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt(nowSec)
    .setExpirationTime(expSec)
    .sign(key);

  const base = params.bindings.betterAuthUrl.replace(/\/+$/, "");
  return {
    url: `${base}/api/v1/files/download/${encodeURIComponent(token)}`,
    token,
    expiresAt: expSec * 1000,
  };
}

export async function verifySignedDownloadToken(
  token: string,
  bindings: V1RuntimeBindings,
  nowMs?: number
): Promise<SignedDownloadClaims | null> {
  if (!token || token.length > 4096) {
    return null;
  }
  try {
    const key = await deriveSigningKey(bindings.betterAuthSecret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      issuer: SIGNING_ISSUER,
      audience: SIGNING_AUDIENCE,
      currentDate: nowMs !== undefined ? new Date(nowMs) : undefined,
      clockTolerance: 0,
    });
    if (
      payload.typ !== "r2_get" ||
      typeof payload.wid !== "string" ||
      typeof payload.fid !== "string" ||
      typeof payload.key !== "string" ||
      typeof payload.pur !== "string" ||
      typeof payload.mime !== "string" ||
      typeof payload.name !== "string" ||
      !(FILE_PURPOSES as readonly string[]).includes(payload.pur) ||
      !isCanonicalWorkspaceKey(payload.key, payload.wid)
    ) {
      return null;
    }
    return {
      typ: "r2_get",
      wid: payload.wid,
      fid: payload.fid,
      key: payload.key,
      pur: payload.pur as FilePurpose,
      mime: payload.mime,
      name: payload.name,
    };
  } catch {
    return null;
  }
}
