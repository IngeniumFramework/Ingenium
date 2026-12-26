import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
  splitting: false,
  treeshake: true,
  // Both are peer dependencies and must never be bundled. A second copy of
  // `@opentelemetry/api` would have its own global tracer provider and context
  // manager, and every span made here would be a no-op.
  external: ['ingenium', '@opentelemetry/api'],
})
