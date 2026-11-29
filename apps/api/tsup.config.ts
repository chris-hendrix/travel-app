import { defineConfig } from "tsup";

export default defineConfig({
  entry: { server: "src/server.ts", "mcp-admin": "src/mcp/admin.ts" },
  outDir: "dist",
  format: "esm",
  target: "node22",
  platform: "node",
  splitting: false,
  clean: true,
  // Don't bundle node_modules — they're installed on Railway
  noExternal: [/^@journiful\/shared/],
  // Resolve path aliases
  esbuildOptions(options) {
    options.alias = {
      "@": "./src",
    };
  },
});
