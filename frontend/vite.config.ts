import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import { resolve, dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    react(),
    {
      name: "raw-text-loader",
      resolveId(source, importer) {
        if (source.endsWith(".txt?raw")) {
          if (importer) {
            const importerDir = dirname(importer);
            const cleanSource = source.replace("?raw", "");
            const resolved = resolve(importerDir, cleanSource);
            return resolved + "?raw";
          }
        }
      },
      load(id) {
        if (id.endsWith(".txt?raw")) {
          const filePath = id.replace("?raw", "");
          if (existsSync(filePath)) {
            const content = readFileSync(filePath, "utf-8");
            return `export default ${JSON.stringify(content)}`;
          }
        }
      },
    },
  ],
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  assetsInclude: ["**/*.txt"],
  server: {
    port: 3000,
    hmr: {
      overlay: true,
    },
    watch: {
      usePolling: false,
      ignored: ["**/node_modules/**", "**/.git/**", "**/src-tauri/target/**"],
    },
    headers: {
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Opener-Policy": "same-origin",
    },
    warmup: {
      clientFiles: [
        "./src/main.tsx",
        "./src/App.tsx",
        "./src/components/PreviewPanel.tsx",
        "./src/components/Timeline.tsx",
        "./src/components/Inspector.tsx",
        "./src/components/MediaLibrary.tsx",
      ],
    },
  },
  optimizeDeps: {
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "zustand",
      "lucide-react",
    ],
    esbuildOptions: {
      target: "esnext",
    },
    holdUntilCrawlEnd: false,
  },
  esbuild: {
    target: "esnext",
    logOverride: { "this-is-undefined-in-esm": "silent" },
    drop: process.env.NODE_ENV === "production" ? ["debugger"] : [],
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "esnext",
    // The app loads local files, so a single CSS file is best
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        // Use function form for cross-platform path matching (Windows backslashes)
        manualChunks(id) {
          // Normalize path separators for cross-platform matching
          const normalizedId = id.replace(/\\/g, "/");

          // React core, rarely changes
          if (normalizedId.includes("node_modules/react-dom") || normalizedId.includes("node_modules/react/")) {
            return "react-vendor";
          }
          // Zustand, small and stable
          if (normalizedId.includes("node_modules/zustand")) {
            return "state-vendor";
          }
          // Lucide icons, large but stable
          if (normalizedId.includes("node_modules/lucide-react")) {
            return "icons-vendor";
          }
        },
      },
    },
    sourcemap: false,
    chunkSizeWarningLimit: 1000,
    minify: "esbuild",
    // Inline small assets to reduce file count (local files, no network)
    assetsInlineLimit: 8192,
    // Local files do not benefit from modulepreload hints
    modulePreload: false,
  },
  base: "./",
  cacheDir: "node_modules/.vite",
});
