// ─────────────────────────────────────────────────────────────────────────────
//  Step 2 — Path params and the query string.
//
//  Concepts:
//    • `:name` in the route declares a path param → `ctx.params.name`
//    • A param always matches exactly one segment, so `/posts` and
//      `/posts/:slug` are two routes
//    • `ctx.query` is a URLSearchParams instance (`.get`, `.getAll`)
//    • Returning an object reflects to JSON automatically
//
//  Run:        npm run 2
//  Try it:     curl http://localhost:3000/users/42
//              curl 'http://localhost:3000/search?q=ingenium&page=2'
//              curl http://localhost:3000/posts
//              curl http://localhost:3000/posts/hello-world
// ─────────────────────────────────────────────────────────────────────────────

import { ingenium } from 'ingenium'

const app = ingenium()

app.get('/users/:id', (ctx) => ({
  id: ctx.params.id,
}))

app.get('/posts', () => ({ posts: ['hello-world'] }))

app.get('/posts/:slug', (ctx) => ({ slug: ctx.params.slug }))

app.get('/search', (ctx) => ({
  query: ctx.query.get('q'),
  page: Number(ctx.query.get('page') ?? 1),
}))

const server = await app.listen(3000)
console.log(`Listening on http://localhost:${server.port}`)
