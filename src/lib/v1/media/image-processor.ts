import jpeg from "jpeg-js";
import UPNG from "upng-js";
import webpDecFactory, { type WebpDecModule } from "@jsquash/webp/codec/dec/webp_dec.js";
import webpEncFactory, { type WebpEncModule } from "@jsquash/webp/codec/enc/webp_enc.js";
import { defaultOptions as WEBP_DEFAULT_OPTIONS } from "@jsquash/webp/meta.js";
import type { FilePurpose } from "@/lib/v1/media/signing";

export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MiB (§6)
export const MAX_WORKSPACE_QUOTA_BYTES = 100 * 1024 * 1024; // 100 MiB (§6)
export const MAX_IMAGE_LONGEST_EDGE = 2048;
const MAX_DECODED_PIXELS = 36_000_000;
const MAX_DECODED_DIMENSION = 12_000;

export type DetectedFileFormat = "jpeg" | "png" | "webp" | "pdf";

export interface ProcessedImageResult {
  kind: "image";
  sourceFormat: "jpeg" | "png" | "webp";
  sourceSha256: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  outputBytes: Uint8Array;
  outputMime: "image/webp";
}

export interface ProcessedPdfResult {
  kind: "pdf";
  sourceFormat: "pdf";
  sourceSha256: string;
  outputBytes: Uint8Array;
  outputMime: "application/pdf";
}

export type ProcessedMediaResult = ProcessedImageResult | ProcessedPdfResult;

let cachedWebpEnc: Promise<WebpEncModule> | null = null;
let cachedWebpDec: Promise<WebpDecModule> | null = null;

function ensureImageDataShim(): void {
  if (typeof globalThis.ImageData === "undefined") {
    // Minimal ImageData shim for Emscripten webp_dec in workerd / Node runtimes.
    (globalThis as unknown as { ImageData: unknown }).ImageData = class ImageDataShim {
      readonly data: Uint8ClampedArray;
      readonly width: number;
      readonly height: number;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    };
  }
}

function createWasmInstantiator(wasmModule: WebAssembly.Module) {
  return (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance) => void
  ) => {
    const instance = new WebAssembly.Instance(wasmModule, imports);
    successCallback(instance);
    return instance.exports;
  };
}

async function getWebpEncoder(): Promise<WebpEncModule> {
  ensureImageDataShim();
  if (!cachedWebpEnc) {
    cachedWebpEnc = (async () => {
      const wasmMod = (await import("@jsquash/webp/codec/enc/webp_enc.wasm?module")).default;
      return webpEncFactory({
        noInitialRun: true,
        instantiateWasm: createWasmInstantiator(wasmMod),
      });
    })().catch((err) => {
      cachedWebpEnc = null;
      throw err;
    });
  }
  return cachedWebpEnc;
}

async function getWebpDecoder(): Promise<WebpDecModule> {
  ensureImageDataShim();
  if (!cachedWebpDec) {
    cachedWebpDec = (async () => {
      const wasmMod = (await import("@jsquash/webp/codec/dec/webp_dec.wasm?module")).default;
      return webpDecFactory({
        noInitialRun: true,
        instantiateWasm: createWasmInstantiator(wasmMod),
      });
    })().catch((err) => {
      cachedWebpDec = null;
      throw err;
    });
  }
  return cachedWebpDec;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Sniffs raw bytes strictly by magic header (never trusts client Content-Type).
 * Rejects SVG, HTML, scripts, video, and unknown formats (§6 / SEC17).
 */
export function sniffFileFormat(bytes: Uint8Array): DetectedFileFormat | null {
  if (bytes.byteLength < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }

  // WebP: "RIFF" <4 bytes> "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }

  // PDF: "%PDF-"
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "pdf";
  }

  return null;
}

export function isFormatAllowedForPurpose(
  purpose: FilePurpose,
  format: DetectedFileFormat
): boolean {
  if (purpose === "invoice") {
    return format === "pdf";
  }
  return format === "jpeg" || format === "png" || format === "webp";
}

function assertValidPdfStructure(bytes: Uint8Array): void {
  // Basic structural validation: %PDF-1.x or %PDF-2.x header and %%EOF trailer marker.
  if (bytes.byteLength < 64) {
    throw new Error("Truncated PDF");
  }
  const tailStart = Math.max(0, bytes.byteLength - 2048);
  const tailText = new TextDecoder("latin1").decode(bytes.subarray(tailStart));
  if (!tailText.includes("%%EOF")) {
    throw new Error("Malformed PDF missing EOF");
  }
}

function assertDecodedDimensions(width: number, height: number, byteLength: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_DECODED_DIMENSION ||
    height > MAX_DECODED_DIMENSION ||
    width * height > MAX_DECODED_PIXELS ||
    byteLength !== width * height * 4
  ) {
    throw new Error("Invalid decoded image dimensions");
  }
}

/**
 * Downscales an RGBA image using area-averaged box/bilinear sampling so the
 * longest edge is <= maxEdge while preserving aspect ratio.
 */
function resizeRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((x + 1) * xRatio)));

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;

      for (let sy = sy0; sy < sy1; sy += 1) {
        const rowOffset = sy * srcW * 4;
        for (let sx = sx0; sx < sx1; sx += 1) {
          const idx = rowOffset + sx * 4;
          r += src[idx];
          g += src[idx + 1];
          b += src[idx + 2];
          a += src[idx + 3];
          count += 1;
        }
      }

      const outIdx = (y * dstW + x) * 4;
      dst[outIdx] = Math.round(r / count);
      dst[outIdx + 1] = Math.round(g / count);
      dst[outIdx + 2] = Math.round(b / count);
      dst[outIdx + 3] = Math.round(a / count);
    }
  }

  return dst;
}

async function decodeToRgba(
  bytes: Uint8Array,
  format: "jpeg" | "png" | "webp"
): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  if (format === "jpeg") {
    // Reject truncated JPEG without EOI marker (FF D9) or corrupt Huffman stream.
    let hasEoi = false;
    for (let i = bytes.byteLength - 2; i >= Math.max(2, bytes.byteLength - 64); i -= 1) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
        hasEoi = true;
        break;
      }
    }
    if (!hasEoi) {
      throw new Error("Truncated JPEG missing EOI");
    }
    const decoded = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: false,
      maxResolutionInMP: 36,
      maxMemoryUsageInMB: 64,
    });
    assertDecodedDimensions(decoded.width, decoded.height, decoded.data.byteLength);
    return {
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.data,
    };
  }

  if (format === "png") {
    // Verify PNG ends with IEND chunk marker so truncated PNGs fail cleanly.
    const hasIend =
      bytes.byteLength >= 12 &&
      bytes[bytes.byteLength - 8] === 0x49 &&
      bytes[bytes.byteLength - 7] === 0x45 &&
      bytes[bytes.byteLength - 6] === 0x4e &&
      bytes[bytes.byteLength - 5] === 0x44;
    if (!hasIend) {
      throw new Error("Truncated PNG missing IEND");
    }
    const decoded = UPNG.decode(bytes);
    if (
      !Number.isInteger(decoded.width) ||
      !Number.isInteger(decoded.height) ||
      decoded.width < 1 ||
      decoded.height < 1 ||
      decoded.width > MAX_DECODED_DIMENSION ||
      decoded.height > MAX_DECODED_DIMENSION ||
      decoded.width * decoded.height > MAX_DECODED_PIXELS
    ) {
      throw new Error("Invalid PNG dimensions");
    }
    const frames = UPNG.toRGBA8(decoded);
    if (!frames || frames.length === 0) {
      throw new Error("PNG decode produced no frames");
    }
    const rgba = new Uint8Array(frames[0]);
    assertDecodedDimensions(decoded.width, decoded.height, rgba.byteLength);
    return {
      width: decoded.width,
      height: decoded.height,
      rgba,
    };
  }

  // WebP via @jsquash/webp WASM decoder
  const decoder = await getWebpDecoder();
  const decoded = decoder.decode(bytes);
  if (!decoded) {
    throw new Error("Corrupt WebP image");
  }
  assertDecodedDimensions(decoded.width, decoded.height, decoded.data.byteLength);
  return {
    width: decoded.width,
    height: decoded.height,
    rgba: new Uint8Array(
      decoded.data.buffer,
      decoded.data.byteOffset,
      decoded.data.byteLength
    ),
  };
}

/**
 * Validates raw uploaded bytes on the server, hashes the original source bytes,
 * decodes real image formats (JPEG/PNG/WebP), strips all EXIF/metadata by decoding
 * to raw pixels, downsizes longest edge <= 2048px, and re-encodes as clean WebP (§6 / SEC17).
 */
export async function processQuarantinedUpload(
  rawBytes: Uint8Array,
  purpose: FilePurpose
): Promise<ProcessedMediaResult> {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_FILE_SIZE_BYTES) {
    throw new Error("File size outside 1B..10MiB limit");
  }

  const format = sniffFileFormat(rawBytes);
  if (!format || !isFormatAllowedForPurpose(purpose, format)) {
    throw new Error("Unsupported or mismatched file format");
  }

  const sourceSha256 = await computeSha256Hex(rawBytes);

  if (format === "pdf") {
    assertValidPdfStructure(rawBytes);
    return {
      kind: "pdf",
      sourceFormat: "pdf",
      sourceSha256,
      outputBytes: rawBytes,
      outputMime: "application/pdf",
    };
  }

  const decoded = await decodeToRgba(rawBytes, format);
  let targetWidth = decoded.width;
  let targetHeight = decoded.height;
  let pixels = decoded.rgba;

  const longestEdge = Math.max(decoded.width, decoded.height);
  if (longestEdge > MAX_IMAGE_LONGEST_EDGE) {
    const scale = MAX_IMAGE_LONGEST_EDGE / longestEdge;
    targetWidth = Math.min(
      MAX_IMAGE_LONGEST_EDGE,
      Math.max(1, Math.round(decoded.width * scale))
    );
    targetHeight = Math.min(
      MAX_IMAGE_LONGEST_EDGE,
      Math.max(1, Math.round(decoded.height * scale))
    );
    pixels = resizeRgba(
      decoded.rgba,
      decoded.width,
      decoded.height,
      targetWidth,
      targetHeight
    );
  }

  const encoder = await getWebpEncoder();
  const encoded = encoder.encode(pixels, targetWidth, targetHeight, {
    ...WEBP_DEFAULT_OPTIONS,
    quality: 82,
    method: 4,
  });
  if (!encoded || encoded.byteLength < 12) {
    throw new Error("WebP re-encoding failed");
  }

  // Copy out of WASM linear memory so the buffer stays safe after subsequent encodes.
  const outputBytes = new Uint8Array(encoded.byteLength);
  outputBytes.set(encoded);

  if (
    outputBytes.byteLength > MAX_FILE_SIZE_BYTES ||
    sniffFileFormat(outputBytes) !== "webp"
  ) {
    throw new Error("Invalid WebP output");
  }

  return {
    kind: "image",
    sourceFormat: format,
    sourceSha256,
    originalWidth: decoded.width,
    originalHeight: decoded.height,
    width: targetWidth,
    height: targetHeight,
    outputBytes,
    outputMime: "image/webp",
  };
}
