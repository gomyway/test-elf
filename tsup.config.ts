import { defineConfig } from "tsup";

export default defineConfig({
  entry: { cli: "src/cli.ts", elf: "src/elf.ts" },
  format: ["esm"],
  target: "node22",
  outDir: "dist",
  clean: true,
  splitting: false,
  sourcemap: false,
  dts: false,
  banner: { js: "#!/usr/bin/env node" },
});
