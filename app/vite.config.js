import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The app shares the program client with the services (../src). Dedupe makes
// those files use the app's copies of these packages.
export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: { dedupe: ["@solana/web3.js", "@solana/spl-token", "@noble/curves", "@noble/hashes", "buffer"] },
  server: { port: 5173, host: true, fs: { allow: [".."] } },
});
