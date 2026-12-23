// Default template: full Express-like example.

export const defaultTemplate: Record<string, string> = {
  'package.json': `{
  "name": "\${NAME}",
  "version": "0.0.1",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "start": "tsx src/index.ts",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "ingenium": "~\${INGENIUM_VERSION}"
  },
  "devDependencies": {
    "@types/node": "^22.5.0",
    "tsx": "^4.19.0",
    "typescript": "^5.6.0"
  },
  "engines": {
    "node": ">=20.0.0"
  }
}
`,

  'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2022"],
    "types": ["node"],
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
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

const app = ingenium()

// Logger middleware: the same (ctx, next) pattern Koa users will recognize.
const logger: IngeniumMiddleware = async (ctx, next) => {
  const start = Date.now()
  await next()
  console.log(\`\${ctx.method} \${ctx.path} -> \${Date.now() - start}ms\`)
}
app.use(logger)

// GET /: return any value, Ingenium reflects it to the wire.
app.get('/', () => 'Hello from \${NAME}')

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

An Ingenium project scaffolded with \`ingenium new\`.

## Run

\`\`\`bash
npm install
npm run dev        # tsx watch
npm start          # one-shot
npm run typecheck  # tsc --noEmit
\`\`\`

Server starts on http://localhost:3000 (set \`PORT\` to change it).

## Routes

- \`GET  /\`: hello
- \`GET  /users/:id\`: echoes the param
- \`POST /echo\`: echoes the JSON body
- \`GET  /api/health\`: \`{ ok: true }\`
- \`GET  /api/version\`: \`{ version: '0.0.1' }\`
`,
}
