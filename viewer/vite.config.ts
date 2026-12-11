import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Two pages, both static files under the stack's viewer/ prefix:
//   /            the map explorer (CatalogExplorerApp)
//   /portal.html the dataset portal (CatalogPortalApp)
//   /add.html    Add Data: sign in, then the wizard (src/add)
//   /receipt.html administrators: everything the stack installed, live from CloudFormation (src/receipt)
// Both use hash URLs, so CloudFront needs no rewrite rules.
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    // MapLibre alone is most of the bundle; splitting it further gains little for a map-first app.
    chunkSizeWarningLimit: 2000,
    // The licences of every package bundled into the viewer, served beside it at /third-party-licenses.md. Their
    // MIT, BSD and ISC terms ask for the notices to travel with copies, and minifying strips them from the code.
    license: { fileName: "third-party-licenses.md" },
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        portal: resolve(import.meta.dirname, "portal.html"),
        add: resolve(import.meta.dirname, "add.html"),
        receipt: resolve(import.meta.dirname, "receipt.html"),
      },
    },
  },
  test: {
    environment: "jsdom",
  },
});
