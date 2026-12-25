import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Keep default dynamic Workers runtime with no public/edge tenant cache.
export default defineCloudflareConfig({});
