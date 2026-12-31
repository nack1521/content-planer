import { createRequire } from "node:module";
import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

initOpenNextCloudflareForDev();

const require = createRequire(import.meta.url);
const webpDecWasmPath = require.resolve("@jsquash/webp/codec/dec/webp_dec.wasm");
const webpEncWasmPath = require.resolve("@jsquash/webp/codec/enc/webp_enc.wasm");

const nextConfig: NextConfig = {
  experimental: {
    cpus: 1,
    workerThreads: false,
    webpackBuildWorker: true,
    webpackMemoryOptimizations: true,
  },
  webpack(config, { isServer }) {
    if (isServer) {
      const existingExternals = Array.isArray(config.externals)
        ? config.externals
        : config.externals
          ? [config.externals]
          : [];
      config.externals = [
        ...existingExternals,
        (
          data: { request?: string },
          callback: (err?: Error | null, result?: string) => void
        ) => {
          if (data.request === "@jsquash/webp/codec/dec/webp_dec.wasm?module") {
            return callback(null, `module ${webpDecWasmPath}?module`);
          }
          if (data.request === "@jsquash/webp/codec/enc/webp_enc.wasm?module") {
            return callback(null, `module ${webpEncWasmPath}?module`);
          }
          return callback();
        },
      ];
    }
    return config;
  },
  async headers() {
    const privateNoStoreHeaders = [
      { key: "Cache-Control", value: "private, no-store" },
      { key: "Referrer-Policy", value: "no-referrer" },
    ];
    return [
      { source: "/", headers: privateNoStoreHeaders },
      { source: "/login", headers: privateNoStoreHeaders },
      { source: "/invites/:path*", headers: privateNoStoreHeaders },
      { source: "/playground", headers: privateNoStoreHeaders },
      { source: "/th", headers: privateNoStoreHeaders },
      { source: "/th/:path*", headers: privateNoStoreHeaders },
      { source: "/en", headers: privateNoStoreHeaders },
      { source: "/en/:path*", headers: privateNoStoreHeaders },
      { source: "/v1", headers: privateNoStoreHeaders },
      { source: "/v1/:path*", headers: privateNoStoreHeaders },
    ];
  },
};

export default nextConfig;
