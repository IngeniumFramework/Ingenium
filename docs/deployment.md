# Production deployment

Ingenium is intentionally minimal at the network edge: it does not terminate TLS, run as a process supervisor, or ship its own observability layer. The job of the surrounding stack is to handle those things, and the framework is designed to slot in cleanly behind a reverse proxy.

This guide covers the patterns we recommend for production. Ingenium requires Node.js 20+; Node 24 LTS is recommended (see `.nvmrc`). Set `NODE_ENV=production`: it turns off development warnings, hides the messages of unexpected errors from clients, and makes session cookies `Secure`.

---

## Behind nginx

Recommended for self-hosted deployments. Nginx terminates TLS, sets `X-Forwarded-*` headers, and proxies to Ingenium over `127.0.0.1`.

```nginx
upstream ingenium_app {
  server 127.0.0.1:3000 keepalive 32;
  keepalive_timeout 60s;
}

server {
  listen 443 ssl http2;
  server_name app.example.com;

  ssl_certificate     /etc/letsencrypt/live/app.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/app.example.com/privkey.pem;

  location / {
    proxy_pass http://ingenium_app;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_read_timeout 60s;
  }
}
```

Match in your app:

```ts
const app = ingenium({ trustProxy: 'loopback' })
```

`'loopback'` trusts `127.0.0.0/8` and `::1` — exactly the nginx-on-localhost case. `ctx.ip`, `ctx.protocol`, and `ctx.hostname` will then reflect the original client. Without `trustProxy`, every client seems to have the address of the proxy, and [`rateLimit`](./api/middleware.md#ingeniumratelimitopts) treats them all as one.

---

## Behind Caddy

Caddy auto-provisions TLS certificates and sets the right headers by default.

```caddyfile
app.example.com {
  reverse_proxy localhost:3000
}
```

App config: same as nginx — `trustProxy: 'loopback'`.

---

## Behind a CDN (Cloudflare, Fastly, Vercel)

CDNs sit on public IPs you don't control. `'loopback'` and `'uniquelocal'` keywords won't cover them.

```ts
// Option 1: trust the entire chain. Only safe if a firewall accepts nothing but the
// CDN: any other client can claim any address. Warns in development.
const app = ingenium({ trustProxy: true })

// Option 2: explicitly list the CDN's published IP ranges.
const app = ingenium({
  trustProxy: [
    '173.245.48.0/20',  // Cloudflare ranges (example — pull current list from CDN docs)
    '103.21.244.0/22',
    // ...
  ],
})

// Option 3: predicate-based (e.g. integrate with a service-discovery feed).
const app = ingenium({
  trustProxy: (ip, hopIdx) => isKnownEdgeIp(ip),
})
```

Cloudflare publishes its current IP ranges at https://www.cloudflare.com/ips/ — refresh periodically.

---

## Docker

Multi-stage Dockerfile with a non-root runtime user.

```dockerfile
# ── build stage ───────────────────────────────────────────────────────────────
FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY tsconfig.json ./
# (Optional) compile if your build step writes to dist/
# RUN npx tsup

# ── runtime stage ─────────────────────────────────────────────────────────────
FROM node:24-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
COPY package*.json ./

ENV NODE_ENV=production
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1))"

CMD ["node", "src/index.ts"]
```

Node 24 runs TypeScript files directly. On Node 20, compile first or use `tsx`; on Node 22, add `--experimental-strip-types`.

Compose snippet:

```yaml
services:
  app:
    build: .
    init: true                # PID 1 → forwards SIGTERM/SIGINT correctly
    ports: ["3000:3000"]
    env_file: .env
    restart: unless-stopped
```

`init: true` runs a small init process as PID 1, which forwards signals and cleans up child processes. Node as PID 1 ignores `SIGTERM` unless the app handles it, as `gracefulShutdown` does.

---

## Environment variables (12-factor)

Validate config at boot and fail fast. `apps/notes-api/src/config.ts` is a working example.

```ts
import { z } from 'zod'

const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().url(),
  SESSION_SECRET: z.string().min(32),
  CSRF_SECRET: z.string().min(32),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
})

export type AppConfig = z.infer<typeof ConfigSchema>

export function loadConfig(): AppConfig {
  const result = ConfigSchema.safeParse(process.env)
  if (!result.success) {
    console.error('Invalid environment:', result.error.flatten().fieldErrors)
    process.exit(1)
  }
  return result.data
}
```

Boot:

```ts
const cfg = loadConfig()
const app = ingenium({ trustProxy: 'loopback' })
const server = await app.listen(cfg.PORT, cfg.HOST)
```

---

## Limits

```ts
const app = ingenium({
  trustProxy: 'loopback',
  requestTimeoutMs: 30_000,        // default: none
  maxRequestBytes: 10_000_000,     // default: 2 MiB
})
```

- **`requestTimeoutMs`** answers 503 when hooks, middleware and the handler together take too long. The code itself keeps running, so give database and HTTP calls their own timeouts too.
- **`maxRequestBytes`** limits every request body. `ctx.body.json()` and the other parsers stop at 100 kB unless you pass a higher limit per call.
- Clients that send slowly are limited by Node on HTTP/1.1, and by the [adapter options](./api/transports.md#http2adapteroptions) on HTTP/2. Clients that take less than 64 KB of a response in 120 seconds are disconnected ([`responseStallTimeoutMs`](./api/transports.md#nodeadapteroptions)).

---

## Graceful shutdown

Wire `gracefulShutdown` after `listen()`. Without it, SIGTERM kills the server immediately and in-flight requests are dropped.

```ts
import { ingenium, gracefulShutdown } from 'ingenium'

const cfg = loadConfig()
const app = ingenium()
const server = await app.listen(cfg.PORT, cfg.HOST)

gracefulShutdown(server, {
  gracefulTimeoutMs: 10_000,         // close remaining connections after 10s
  signals: ['SIGTERM', 'SIGINT'],
  onShutdown: async () => {
    await db.close()                 // requests and jobs are done by now
  },
})
```

Behavior on signal:
1. Stop accepting new connections and stop cron timers.
2. Wait for in-flight requests and running queue jobs. Jobs get up to `queueDrainTimeoutMs` (10 seconds by default).
3. After `gracefulTimeoutMs`, destroy the connections that are still open.
4. Run your `onShutdown` cleanup (database, log flush, etc).
5. Exit with code 0, or 1 if a step failed.

A second signal during shutdown → immediate `process.exit(1)` (force quit).

For Kubernetes set `terminationGracePeriodSeconds: 30` (or larger than your `gracefulTimeoutMs + onShutdown` budget) on the pod spec.

---

## Observability

Ingenium doesn't ship a logger; bring your own. The plugin pattern below gives you per-request structured logs with request IDs.

```ts
import pino from 'pino'
import { ingenium, type IngeniumContext, type IngeniumPlugin } from 'ingenium'
import { randomUUID } from 'node:crypto'

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' })

const observability: IngeniumPlugin = (app) => {
  app.decorateRequest('reqId', () => randomUUID())
  app.decorateRequest('log', (ctx) =>
    logger.child({ reqId: (ctx as IngeniumContext & { reqId: string }).reqId })
  )

  app.hooks.onRequest((ctx) => {
    const start = Date.now()
    ;(ctx.state as { _start: number })._start = start
  })

  app.hooks.onResponse((ctx) => {
    const log = (ctx as IngeniumContext & { log: pino.Logger }).log
    const ms = Date.now() - (ctx.state as { _start: number })._start
    log.info({
      method: ctx.method, path: ctx.path, status: ctx._statusCode, ms,
    }, 'request')
  })

  app.hooks.onError((err, ctx) => {
    const log = (ctx as IngeniumContext & { log: pino.Logger }).log
    log.error({ err, method: ctx.method, path: ctx.path }, 'unhandled')
  })
}

await app.register(observability)
```

OpenTelemetry: there isn't a first-party instrumentation yet. The plugin lifecycle (`onRequest`, `onResponse`, `onError`) gives you the hook points to wire OTel manually; a dedicated package does not exist yet.

---

## Several instances

The default stores for sessions, rate limits, idempotency keys and queues keep their data in the process. With more than one instance, use the stores from [`ingenium-redis`](../packages/ingenium-redis). `app.cron()` jobs run in every instance; take a lock in the handler if a job must run once.

---

## HTTPS

Ingenium does not terminate TLS in core. Two paths:

1. **Reverse proxy (recommended).** nginx, Caddy, Cloudflare, fly.io, Vercel — they all do TLS better than a Node process can. Run Ingenium on plain HTTP behind them.
2. **Direct via Http2Adapter.** When you need ALPN HTTP/2 end-to-end without an intermediate proxy, use `Http2Adapter`:
   ```ts
   import { ingenium, Http2Adapter } from 'ingenium'
   import { readFileSync } from 'node:fs'

   const app = ingenium({
     transport: new Http2Adapter({
       cert: readFileSync('/etc/ssl/cert.pem'),
       key:  readFileSync('/etc/ssl/key.pem'),
       allowHttp1: true,
     }),
   })
   await app.listen(443, '0.0.0.0')
   ```
   You're responsible for cert rotation (watch the file, restart on change, or use a process manager that does).

---

## Process management

### systemd unit

```ini
# /etc/systemd/system/ingenium.service
[Unit]
Description=Ingenium app
After=network.target

[Service]
Type=simple
User=node
WorkingDirectory=/opt/ingenium
Environment="NODE_ENV=production"
EnvironmentFile=/etc/ingenium/env
# Node 24; see the Docker section for older versions
ExecStart=/usr/bin/node src/index.ts
Restart=on-failure
RestartSec=2
KillSignal=SIGTERM
# Longer than gracefulTimeoutMs
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
```

### PM2

```sh
pm2 start src/index.ts --name ingenium \
  --interpreter node \
  --kill-timeout 15000
```

### Kubernetes Deployment (minimal)

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ingenium
spec:
  replicas: 3
  selector: { matchLabels: { app: ingenium } }
  template:
    metadata: { labels: { app: ingenium } }
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: app
          image: my-registry/ingenium:latest
          ports: [{ containerPort: 3000 }]
          envFrom: [{ secretRef: { name: ingenium-env } }]
          readinessProbe:
            httpGet: { path: /api/health, port: 3000 }
            periodSeconds: 5
          livenessProbe:
            httpGet: { path: /api/health, port: 3000 }
            periodSeconds: 30
            failureThreshold: 3
```

---

## Pre-flight checklist

Before pushing an Ingenium app to production, verify:

- [ ] `NODE_ENV=production`
- [ ] `requestTimeoutMs` set, and `maxRequestBytes` fits your largest upload
- [ ] Redis stores in use if you run more than one instance
- [ ] Rate limiters with the same `windowMs` and `max` have a [`name`](./api/middleware.md#several-limiters) each if they share a store or a Redis
- [ ] `trustProxy` set correctly for your edge (loopback / CIDR list / `true`)
- [ ] `gracefulShutdown(server, { gracefulTimeoutMs })` wired after `listen()`
- [ ] `sessionMiddleware` (if used) takes its `secret` from a secrets manager, as an array when you rotate it
- [ ] `ingenium.csrf({ secret, sessionBinding })` enabled for any cookie-authenticated mutating routes
- [ ] `ingenium.cors({ origin })` configured to your actual allowed origins (no `'*'` or `true` with credentials)
- [ ] `origin` set on every WebSocket route that relies on cookies, and clients authenticated in the handler, because middleware does not run there
- [ ] `ingenium.rateLimit({ windowMs, max })` on auth endpoints at minimum
- [ ] `ingenium.static(...)` is NOT being used to serve user-uploaded content from a public directory unsanitized
- [ ] Body size limits are appropriate for each endpoint (`ctx.body.json(schema, maxBytes)`)
- [ ] Error handler logs server-side context but does not leak stack traces to clients
- [ ] Health endpoint exists and is exempt from rate-limiting + CSRF
- [ ] Process supervisor forwards SIGTERM (Docker `init: true`, k8s default OK)
- [ ] Metrics or structured logs going somewhere you'll actually look
