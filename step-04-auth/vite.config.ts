import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf builds the Worker with Vite and Cloudflare's plugin, which reads the
// typed cloudflare.config.ts. Keeping the config here means `cf dev`,
// `cf build` and `cf deploy` all use the same bundler.
export default defineConfig({
  plugins: [cloudflare()],
});
