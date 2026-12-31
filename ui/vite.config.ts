/// <reference types="vitest/config" />
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
// import { analyzer } from "vite-bundle-analyzer";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => {
  const isDev = mode === "development";
  return {
    base: "./",
    plugins: [react(), tailwindcss()],
    define: {
      "process.env.NODE_ENV": JSON.stringify(mode),
    },
    build: {
      sourcemap: isDev,
      minify: !isDev,
      // scripts/embed-dist.js reads the manifest to find files only the player uses.
      manifest: true,
      rolldownOptions: {
        input: {
          status: resolve(import.meta.dirname, "status.html"),
          player: resolve(import.meta.dirname, "player.html"),
        },
      },
    },
    server: {
      // 开发时如需代理本地播放器服务，请在这里按需配置 proxy
      proxy: {},
    },
    test: {
      include: ["src/**/*.test.ts"],
    },
  };
});
