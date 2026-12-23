# Example: Ingenium on Bun

A minimal Ingenium server that uses `BunAdapter` instead of the default
Node `http` transport. Same routes, same handlers, same `ctx` — only the
underlying server changes.

## Requirements

- **Bun >= 1.1.0** ([install](https://bun.sh)). This example is intentionally
  Bun-only and will not fall back to Node — `BunAdapter` throws at startup
  if `Bun` isn't defined in the global scope. If you want Node, use the
  default transport (the [`basic` example](../basic)).

## Run

Bun loads the workspace packages from their compiled `dist/`, so build them
once first:

```sh
npm install          # from the repo root
npm run build        # from the repo root
cd examples/with-bun
bun run start
```

In your own project, `bun add ingenium ingenium-bun` is all you need.

Then:

```sh
curl http://localhost:3000/
curl -X POST -H "content-type: application/json" \
  -d '{"hello":"bun"}' http://localhost:3000/echo
```

## Why a separate transport?

`Bun.serve()` uses the WinterCG `Request` / `Response` shape, not Node's
`IncomingMessage` / `ServerResponse`. `BunAdapter` translates between the
two so the framework's pooled `IngeniumContext` and lazy body parsers work
unchanged. See [`packages/ingenium-bun`](../../packages/ingenium-bun)
for the adapter source and known limitations.
