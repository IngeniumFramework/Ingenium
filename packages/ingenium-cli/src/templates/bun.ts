// Bun template: full example wired through ingenium-bun's BunAdapter.

export const bunTemplate: Record<string, string> = {
  'package.json': `{
  "name": "\${NAME}",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "bun --watch src/index.ts",
    "start": "bun src/index.ts",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "ingenium": "~\${INGENIUM_VERSION}",
    "ingenium-bun": "~\${INGENIUM_VERSION}"
  },
  "devDependencies": {
    "@types/bun": "^1.1.0",
    "typescript": "^5.6.0"
  },
  "engines": {
    "bun": ">=1.1.0"
  }
}
`,

  'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2022"],
    "types": ["bun"],
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "noEmit": true
  },
  "include": ["src/**/*.ts"]
}
`,

  '.gitignore': `node_modules
dist
.env
.env.*
!.env.example
*.log
.DS_Store
`,

  'src/index.ts': `import { ingenium, IngeniumError, type IngeniumMiddleware } from 'ingenium'
import { BunAdapter } from 'ingenium-bun'

// Same app surface as on Node: only the transport underneath changes.
const app = ingenium({ transport: new BunAdapter() })

// Logger middleware: the same (ctx, next) pattern Koa users will recognize.
const logger: IngeniumMiddleware = async (ctx, next) => {
  const start = Date.now()
  await next()
  console.log(\`\${ctx.method} \${ctx.path} -> \${Date.now() - start}ms\`)
}
app.use(logger)

// GET /: return any value, Ingenium reflects it to the wire.
app.get('/', () => 'Hello from \${NAME} (Bun)')

// GET /users/:id: typed params from the path string.
app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))

// POST /echo: the body is parsed lazily, no body-parser middleware needed.
app.post('/echo', async (ctx) => {
  const payload = await ctx.body.json<Record<string, unknown>>()
  return { youSent: payload }
})

// Sub-router mounted at /api.
const api = ingenium.Router()
api.get('/health', () => ({ ok: true }))
api.get('/version', () => ({ version: '0.0.1' }))
app.use('/api', api)

// Centralized error handler. Framework errors (404, 405, invalid JSON, ...)
// already carry the right status: rethrow them to the built-in boundary.
// Anything else is a bug, so log it and keep the details off the wire.
app.onError((err, ctx) => {
  if (err instanceof IngeniumError) throw err
  console.error('handler error:', err)
  ctx.json({ error: 'internal server error' }, 500)
})

const server = await app.listen(Number(process.env.PORT ?? 3000))
console.log(\`Listening on http://localhost:\${server.port}\`)
`,

  'README.md': `# \${NAME}

An Ingenium project running on Bun via \`ingenium-bun\`.

## Run

\`\`\`bash
bun install
bun run dev        # bun --watch
bun start          # one-shot
bun run typecheck  # tsc --noEmit
\`\`\`

Server starts on http://localhost:3000 (set \`PORT\` to change it).
`,
}
