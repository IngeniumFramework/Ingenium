# ingenium-example-basic

A minimal Ingenium hello-world server showing middleware, route params, JSON body parsing, static files, decorators, the error boundary, and graceful shutdown. Run `npm install` once at the repo root, then `npm run dev` from this directory (uses `tsx`, so any Node 20+ works); `npm start` runs the same file. The server listens on port 3000 and exposes:

- `GET /` — returns the string `Hello from Ingenium` (text/plain)
- `GET /health` — returns `{ "ok": true }` as JSON
- `GET /users/:id` — returns `{ "id": "<param>" }` as JSON
- `POST /echo` — parses the JSON body and echoes it back as `{ "youSent": ... }`
- `GET /hello.txt` and any other file under `./public`, served via `ingenium.static('./public')`

A logger middleware times every request and prints `METHOD PATH -> Nms`, reading a per-request `ctx.startedAt` attached with `app.decorateRequest`. The `app.onError` handler logs unexpected errors and replies with a generic JSON 500; framework errors such as 404 or invalid JSON are rethrown so they keep their own status. On `SIGINT`/`SIGTERM` the server drains in-flight requests via `gracefulShutdown` (default 10s timeout) before exiting.
