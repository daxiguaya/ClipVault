import { defineConfig } from "vite";

const base = process.env.BASE_PATH || "/clipvault/";

export default defineConfig({
  base,
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      [base + "api"]: { target: "http://127.0.0.1:3088", changeOrigin: true },
      [base + "ws"]: { target: "ws://127.0.0.1:3088", ws: true }
    }
  }
});
