// @ts-check
import { defineConfig } from "astro/config";
import netlify from "@astrojs/netlify";

export default defineConfig({
  output: "server",
  // No edge functions or image CDN here, so skip Netlify's local emulation (it needs a matching Deno).
  adapter: netlify({ devFeatures: false }),
  // src/middleware.ts does its own same-origin check (it also covers JSON and fetch posts).
  security: { checkOrigin: false },
  build: { inlineStylesheets: "never" },
  vite: {
    define: {
      // Cache-busting version for /static assets; changes on every build.
      __ASSET_V__: JSON.stringify(Date.now().toString(36)),
    },
  },
});
