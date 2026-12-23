// Minimal template: 10-line hello world.

export const minimalTemplate: Record<string, string> = {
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

  'src/index.ts': `import { ingenium } from 'ingenium'

const app = ingenium()
app.get('/', () => 'Hello from \${NAME}')

const server = await app.listen(Number(process.env.PORT ?? 3000))
console.log(\`Listening on http://localhost:\${server.port}\`)
`,

  'README.md': `# \${NAME}

Minimal Ingenium hello-world.

\`\`\`bash
npm install
npm run dev
\`\`\`

Server starts on http://localhost:3000 (set \`PORT\` to change it).
`,
}
