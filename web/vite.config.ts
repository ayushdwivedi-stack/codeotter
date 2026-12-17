/// <reference types="vitest/config" />
import path from "node:path";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const version = (JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as { version: string }).version;

const apiTarget = `http://127.0.0.1:${process.env.API_PORT || 4747}`;

export default defineConfig({
  define: { "import.meta.env.VITE_VERSION": JSON.stringify(version) },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  server: {
    host: true,
    port: Number(process.env.PORT) || 3000,
    allowedHosts: true,
    hmr: process.env.DISABLE_HMR === "true" ? false : undefined,
    proxy: {
      "/api": apiTarget,
      "/mcp": apiTarget,
      "/webhooks": apiTarget,
      "/auth": apiTarget,
      "/healthz": apiTarget,
      "/og.svg": apiTarget,
    },
  },
  test: { environment: "jsdom", setupFiles: "./src/test-setup.ts", include: ["src/**/*.test.tsx"], css: false },
});
