import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf builds the Worker with Vite and Cloudflare's plugin, which reads the
// typed cloudflare.config.ts. Keeping the config here means `cf dev`,
// `cf build` and `cf deploy` all use the same bundler.
export default defineConfig({
  plugins: [cloudflare()],
  // Better Auth ties cookies, redirects and the OAuth issuer to the exact
  // origin, so the dev server must not silently move to 5174 when 5173 is
  // busy: BETTER_AUTH_URL would no longer match and sign-in would loop.
  server: { port: 5173, strictPort: true },
});
