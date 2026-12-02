import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In dev, /api and /rpc go to the public demo network (or a local one via TILT_DEV_TARGET).
const target = process.env.TILT_DEV_TARGET ?? "https://tilt.46-62-214-3.sslip.io";

export default defineConfig({
  plugins: [react()],
  build: { target: "es2022", chunkSizeWarningLimit: 2_000 },
  server: {
    proxy: {
      "/api": { target, changeOrigin: true },
      "/rpc": { target, changeOrigin: true },
    },
  },
});
