import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "src/web",
  publicDir: "public",
  plugins: [react()],
  base: process.env.VITE_STATIC ? "./" : "/",
  build: { outDir: process.env.VITE_STATIC ? "../../dist-static" : "../../dist", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://localhost:8787", "/runs": "http://localhost:8787" } },
});
