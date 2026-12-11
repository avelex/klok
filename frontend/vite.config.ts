import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The shared ../.env is the connection seam: when a local devnet is up it
// holds INDEXER_URL (and YACI_ADMIN_URL), and the app talks to that devnet.
// Otherwise it talks to preprod through Demeter with the key in frontend/.env.
export default defineConfig(({ mode }) => {
  const seam = loadEnv(mode, "..", ["INDEXER_URL", "YACI_ADMIN_URL"]);
  return {
    plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util", "process"] })],
    define: {
      __INDEXER_URL__: JSON.stringify(seam.INDEXER_URL ?? ""),
      __YACI_ADMIN_URL__: JSON.stringify(seam.YACI_ADMIN_URL ?? ""),
    },
    resolve: { dedupe: ["@meshsdk/core", "@contracts-library/meshjs"] },
    server: { fs: { allow: [".."] } },
    build: { target: "es2022", chunkSizeWarningLimit: 8000 },
    optimizeDeps: { esbuildOptions: { target: "es2022" } },
  };
});
