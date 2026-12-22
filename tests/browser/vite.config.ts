import { fileURLToPath } from "node:url";
import { env } from "node:process";
import { defineConfig } from "vite";

/** Serves fixed correctness and benchmark fixtures without watching output or dependency trees. */
export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  resolve: {
    // Mitata imports native counters only on server runtimes. Keep that
    // optional dependency resolvable without installing it for the browser.
    alias: env.OPFS_BROWSER_MODE === "benchmark"
      ? { "@mitata/counters": fileURLToPath(new URL("../../bench/browser/counters.ts", import.meta.url)) }
      : {},
  },
  plugins: [{
    name: "opfs-worker-isolation",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (
          request.url?.startsWith("/src/") || request.url?.startsWith("/node_modules/.vite/") ||
          request.url?.startsWith("/tests/browser/fixtures/lzip.") ||
          request.url?.startsWith("/tests/browser/fixtures/lzo.")
        ) {
          response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
          response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        if (
          request.url?.startsWith("/tests/browser/fixtures/xz.") ||
          request.url?.startsWith("/tests/browser/fixtures/xar.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/snappy.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-snappy.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/snappy-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-snappy-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/binhex.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/bzip.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/bzip-block.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/bzip-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/deflate.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/lz4-frame.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/lz4-block.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/lz4-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/encode.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/parallel.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/lzip.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/lzo.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/lzip-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-lzip.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-lzip-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-inflate.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-bzip.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-lz4.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-lz4-block.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/shared-lz4-write.worker.ts") ||
          request.url?.startsWith("/tests/browser/fixtures/wasm.shared.worker.ts")
        ) {
          response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          response.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        next();
      });
    },
  }],
  server: { watch: null, hmr: false },
});
