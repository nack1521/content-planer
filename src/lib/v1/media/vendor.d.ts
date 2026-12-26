declare module "*.wasm" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}

declare module "*.wasm?module" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}

declare module "jpeg-js" {
  export interface JpegDecodeOptions {
    useTArray?: boolean;
    colorTransform?: boolean;
    formatAsRGBA?: boolean;
    tolerantDecoding?: boolean;
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
  }
  export interface JpegDecodedImage {
    width: number;
    height: number;
    data: Uint8Array;
    exifBuffer?: Uint8Array;
  }
  export function decode(
    jpegData: ArrayBuffer | Uint8Array,
    opts?: JpegDecodeOptions
  ): JpegDecodedImage;
  export function encode(
    imgData: { data: Uint8Array; width: number; height: number },
    quality?: number
  ): { data: Uint8Array; width: number; height: number };
}

declare module "upng-js" {
  export interface PngDecoded {
    width: number;
    height: number;
    depth: number;
    ctype: number;
    frames: unknown[];
    tabs: Record<string, unknown>;
    data: Uint8Array;
  }
  export function decode(buff: ArrayBuffer | Uint8Array): PngDecoded;
  export function toRGBA8(img: PngDecoded): ArrayBuffer[];
}

declare module "@jsquash/webp/codec/enc/webp_enc.js" {
  export interface WebpEncodeOptions {
    quality: number;
    target_size: number;
    target_PSNR: number;
    method: number;
    sns_strength: number;
    filter_strength: number;
    filter_sharpness: number;
    filter_type: number;
    partitions: number;
    segments: number;
    pass: number;
    show_compressed: number;
    preprocessing: number;
    autofilter: number;
    partition_limit: number;
    alpha_compression: number;
    alpha_filtering: number;
    alpha_quality: number;
    lossless: number;
    exact: number;
    image_hint: number;
    emulate_jpeg_size: number;
    thread_level: number;
    low_memory: number;
    near_lossless: number;
    use_delta_palette: number;
    use_sharp_yuv: number;
  }
  export interface WebpEncModule {
    encode(
      data: Uint8Array | Uint8ClampedArray,
      width: number,
      height: number,
      options: WebpEncodeOptions
    ): Uint8Array | null;
  }
  export default function webpEncFactory(
    moduleArgs?: Record<string, unknown>
  ): Promise<WebpEncModule>;
}

declare module "@jsquash/webp/codec/dec/webp_dec.js" {
  export interface WebpDecResult {
    width: number;
    height: number;
    data: Uint8ClampedArray;
  }
  export interface WebpDecModule {
    decode(data: Uint8Array | ArrayBuffer): WebpDecResult | null;
  }
  export default function webpDecFactory(
    moduleArgs?: Record<string, unknown>
  ): Promise<WebpDecModule>;
}

declare module "@jsquash/webp/meta.js" {
  import type { WebpEncodeOptions } from "@jsquash/webp/codec/enc/webp_enc.js";
  export const defaultOptions: WebpEncodeOptions;
}
