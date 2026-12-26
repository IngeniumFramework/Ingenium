import { defineConfig } from 'tsup'

export default defineConfig({
  // `client` is a separate bundle: it must stay free of Node built-ins.
  entry: { index: 'src/index.ts', client: 'src/client/index.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
  splitting: false,
  treeshake: true,
})
