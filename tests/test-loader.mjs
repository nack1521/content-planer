import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/headers") {
    return nextResolve("next/headers.js", context);
  }
  if (specifier === "next/cache") {
    return nextResolve("next/cache.js", context);
  }
  if (specifier === "next/navigation") {
    return nextResolve("next/navigation.js", context);
  }
  if (specifier === "next/server") {
    return nextResolve("next/server.js", context);
  }
  if (specifier.endsWith(".wasm?module")) {
    const clean = specifier.slice(0, -"?module".length);
    const resolved = await nextResolve(clean, context);
    return { ...resolved, url: `${resolved.url}?wasm-module`, shortCircuit: true };
  }
  if (specifier.endsWith(".wasm")) {
    const resolved = await nextResolve(specifier, context);
    return { ...resolved, url: `${resolved.url}?wasm-module`, shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    const p = specifier.replace("@/", "./src/");
    const resolved =
      p.endsWith(".ts") || p.endsWith(".tsx") || p.endsWith(".json")
        ? p
        : `${p}.ts`;
    return nextResolve(
      new URL(resolved, "file://" + process.cwd() + "/").href,
      context
    );
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith("?wasm-module")) {
    const fileUrl = url.slice(0, -"?wasm-module".length);
    const absPath = fileURLToPath(fileUrl);
    const b64 = readFileSync(absPath).toString("base64");
    return {
      format: "module",
      shortCircuit: true,
      source: `const bytes = Buffer.from(${JSON.stringify(b64)}, "base64");
const mod = new WebAssembly.Module(bytes);
export default mod;`,
    };
  }
  return nextLoad(url, context);
}
