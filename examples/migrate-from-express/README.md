# ingenium-example-migration

Side-by-side comparison of the same tiny app written in Express and in Ingenium. The two files are intentionally structured line-for-line so a `diff` shows exactly how small the surface change is.

## Run

Run `npm install` once at the repo root, then from this directory:

```
npm run express       # http://localhost:3001
npm run ingenium      # http://localhost:3002
```

Each server exposes the same routes:

- `GET  /users/:id` — 200 with `{ id, name }`, 404 with `{ error }` if missing
- `POST /users` — 201 with the new user, 400 if `id` or `name` aren't strings
- `GET  /api/health` — 200 with `{ ok: true }` (mounted via a sub-router)

Invalid JSON is a 400 in both. Unmatched routes are a 404 in both: Express answers with an HTML page, Ingenium with `{ error, code }`.

## Diffs to look for

1. **Imports**: `express` -> `ingenium`. `express.Router()` -> `ingenium.Router()`.
2. **Handler signature**: `(req, res, next)` collapses into a single `ctx`. `req.params` -> `ctx.params`, `req.body` -> `await ctx.body.json()`, `res.json(x)` -> `ctx.json(x)` or just `return x`.
3. **Body parsing**: `express.json()` is up-front and required; `ingenium.json()` is accepted for compatibility but body parsing is actually lazy (`ctx.body.json()` inside the handler).
4. **Error handling**: Express's 4-arg middleware becomes `app.onError(handler)`. Framework errors (404, invalid JSON) reach it with their status attached; rethrow them to use the built-in responses.
5. **Logger middleware**: Express needs a `res.on('finish')` hook to time the response. Ingenium just `await next()` and the timer naturally wraps the request.

## The one intentional breaking change

In Express, handlers must call `res.send/json/end`. In Ingenium, a handler may also **return** a value and it gets reflected to the wire (objects -> JSON, strings -> text/plain or text/html, etc. — see `API.md`). Both styles are used in `ingenium-version.ts`; you can pick one or mix them. If you `ctx.json(...)` then the return value is ignored, so existing Express-style code keeps working.
