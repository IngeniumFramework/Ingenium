# ADR 0007: Full router backtracking and working optional params

## Status
Accepted (2026-12-23). Amends [ADR 0001](0001-radix-trie-router.md).

## Context
Two promises of the routing contract did not hold:

1. **Precedence.** With `/users/me/x` and `/users/:id/y` registered,
   `GET /users/me/y` returned 404. The matcher took the static branch `me`,
   found no `y` below it, and could only return to a `*wild` ancestor, never to
   the `:id` sibling. Adding a static route could break an unrelated param
   route.
2. **Optional params.** `/users/:id?` is documented, typed (`id?: string`) and
   parsed, but the marker was stripped at insert time. `GET /users` was a 404.

## Decision
**Backtracking.** `find()` keeps one stack of frames. A frame is recorded only
at a level that offers another branch after the one taken, and holds the node,
the segment index, the number of captured params and the next branch to try. On
a dead end the walk resumes from the most recent frame. The order at each level
is unchanged: static, param, wildcard.

A leaf without a handler for the request method counts as a dead end, as it
already did for wildcards. If no other route serves the method, the 405 response
lists the methods of every route that matched the path.

**Optional params.** `compose()` expands an optional-param route into the
patterns it stands for and inserts each one. The matcher does not know about
optionals.

- In a run of optionals only the tail can be missing: `/:year?/:month?` serves
  `/`, `/2026` and `/2026/12`.
- The short form never replaces a route the app registered explicitly, whichever
  came first. Apps that worked around the bug with a separate `/users` route keep
  their behaviour.
- An omitted param is absent from `ctx.params`, matching its type.
- An optional param directly followed by a required one (`/:a?/:b`) throws at
  compose time, because one segment could mean either.

## Consequences

Positive:
- The documented precedence holds for every set of routes. Checked against a
  brute-force matcher with 100,000 random lookups.
- No measurable cost for unambiguous lookups. Frames are allocated lazily, where
  the old matcher allocated its fallback array on every request.
- Backtracking does not open a way around scoped middleware: each expanded
  pattern is classified on its own, and a guard on `/users/me` also covers
  requests that fall back to `/users/:id/...`.
- Middleware prefixes (`use`, mounted routers, `scope`, `before`/`after`) are
  expanded by the same rule, so `app.use('/users/:id?', auth)` guards everything
  that the route `/users/:id?` serves. A prefix covers what is below it, so this
  one covers all of `/users`, `/users/me` included, and `/:lang?` covers the whole
  app. The middleware runs once per request however many forms match. Unlike a
  route, a prefix may have an optional param before a required one.

Negative:
- A path that used to be 404 or 405 can now reach a less specific route. That is
  the intent, but it is visible.
- A lookup can visit more than one branch. The trie is a tree and a node sits at
  a fixed depth, so each node is entered at most once per lookup: the bound is
  the number of registered nodes, not something a client controls.
- The OpenAPI document still lists an optional-param route once, in its full
  form, marked `x-ingenium-optional`.

## Alternatives considered
- **Copy param subtrees into static siblings at compose time.** Keeps the matcher
  free of backtracking, but the trie can grow exponentially with route depth.
- **One trie per method.** Removes the method check from backtracking, but
  building `Allow` then needs a lookup in every trie.
- **Handle optionals in the matcher.** Adds a branch to every lookup for a
  feature that can be resolved entirely at compose time.
