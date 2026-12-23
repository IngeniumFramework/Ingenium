import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/cli.ts'],
  format: ['esm'],
  // An executable has no importable API, so there are no types to emit.
  dts: false,
  sourcemap: false,
  clean: true,
  target: 'node20',
  splitting: false,
  treeshake: true,
})
