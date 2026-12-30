import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const base = env.BASE_PATH || process.env.BASE_PATH || "/clipvault/";
  return {
    base,
    server: {
      host: "0.0.0.0",
      port: 5173,
      proxy: {
        [base + "api"]: { target: "http://127.0.0.1:3088", changeOrigin: true },
        [base + "ws"]: { target: "ws://127.0.0.1:3088", ws: true }
      }
    }
  };
});
