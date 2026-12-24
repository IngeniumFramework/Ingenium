# ingenium-auth

JWT and API-key authentication middleware for [Ingenium](https://www.npmjs.com/package/ingenium).

Extracted from the core package so apps that don't authenticate pay nothing for the JWT/JWKS verification stack. `ingenium` is a peer dependency.

```sh
npm install ingenium ingenium-auth
```

## JWT

The verified token is attached at **`ctx.jwt`** (a `JwtVerified`, not on
`ctx.state`). The framework ships no baked-in `jwt` field — module-augment
`IngeniumContext` to type the payload for your app.

```ts
import { ingenium } from 'ingenium'
import { jwtMiddleware } from 'ingenium-auth'

declare module 'ingenium' {
  interface IngeniumContext {
    jwt?: import('ingenium-auth').JwtVerified<{ sub: string; roles: string[] }>
  }
}

const app = ingenium()

// HMAC secret of at least 32 random bytes (default algorithm: HS256)
app.use(jwtMiddleware({ secret: process.env.JWT_SECRET! }))

app.get('/me', (ctx) => ({ sub: ctx.jwt!.payload.sub }))
```

To verify tokens of an identity provider, use its JWKS endpoint instead. `secret: []`
says that all keys come from there, and the default algorithm becomes RS256:

```ts
app.use(jwtMiddleware({
  secret: [],
  jwksUrl: 'https://issuer.example.com/.well-known/jwks.json',
  issuer: 'https://issuer.example.com/',
  audience: 'https://api.example.com',
}))
```

Set `required: false` to let requests without a token pass, without `ctx.jwt`.

`ctx.jwt.raw` is the token as it was sent, minus padding on the signature, so one
token always gives the same string. **Revoke tokens by their `jti` claim, not by
`raw`**: an ES256/384/512 signature has a second valid form that anyone who holds
the token can compute, and it yields a different `raw` for the same claims.

### What is checked

- **Algorithms.** `alg: none` is rejected, and so is a key of the wrong kind for the
  algorithm. An HMAC algorithm paired with an asymmetric key throws
  `IngeniumJwtKeyAlgMismatchError` at startup. RSA keys need 2048 bits or more.
- **Times.** `exp`, `nbf` and `iat` are enforced with a clock skew of 5 seconds
  (`clockSkewSeconds`). Tokens without `exp` are rejected unless you set
  `requireExp: false`.
- **Audience and issuer**, if you pass them. A key that is present but `undefined`
  or empty throws at startup, because an unset environment variable would
  otherwise switch the check off. Leave the key out to skip the check.
- **Form.** Tokens with a `crit` header and tokens over 64 KiB are rejected. Padding
  (`=`) is accepted because some issuers send it, but on the signature only in the
  exact amount that completes it.
- **Settings.** Empty secrets and durations that are negative or not finite throw at
  startup. An HMAC secret under 32 bytes gives an `IngeniumJwtWeakSecretWarning`.

The client always gets `Invalid token`, whichever check failed. The reason goes to
`logger`, or to `process.emitWarning` without one.

### JWKS

Keys are cached for 10 minutes (`jwksCacheMs`). A token with an unknown key id
triggers a new fetch, at most once every 30 seconds, so rotated keys work soon.

`jwksUrl` must be `https:` and resolve to public addresses only. The connection goes
to the address that was checked, and redirects are refused.

There is one exception to the address. If your app replaced the global `fetch` (APM
agents, test mocks and some polyfills do) or installed a proxy dispatcher, the request
goes through that instead, so that an egress proxy is not bypassed. The name is then
resolved a second time by whoever connects, and a resolver that changes its answer
after the check (DNS rebinding) can point the request at an internal address. The
first such request emits an `IngeniumJwksUnpinnedWarning`. This is fine behind a proxy
that filters destinations itself. If a tenant or a request can influence `jwksUrl`,
do not rely on it: use a `secret` function.

For an issuer on a private network, load the key yourself:

```ts
app.use(jwtMiddleware({
  algorithms: ['RS256'],
  secret: async (header) => loadPublicKey(header.kid),
}))
```

Plain `http:` to localhost works in development. In production it is refused unless
you set `allowInsecureLocalJwks: true`, which is meant for a sidecar on the same
machine. **Never combine it with a `jwksUrl` that a request or a tenant can
influence**: they could make your server send requests to any local service. There
is also no TLS, so whichever local process holds the port decides which tokens are
valid.

## API key

The validated key is attached at **`ctx.apiKey`** (augment `IngeniumContext`
with `apiKey?: string` for typed access).

```ts
import { apiKeyMiddleware } from 'ingenium-auth'

// A list of keys, compared in constant time
app.use('/partners', apiKeyMiddleware({
  keys: process.env.API_KEYS!.split(',').map((key) => key.trim()).filter(Boolean),
}))

// Or a function, for example a database lookup
app.use('/tenants', apiKeyMiddleware({
  keys: async (key) => (await findTenant(key)) !== null,
}))
```

Blank keys in the list throw at startup. The key is read from the `x-api-key` header.
Other places are options:

```ts
app.use(apiKeyMiddleware({
  keys: [process.env.API_KEY!],
  header: 'x-partner-key',
  scheme: 'ApiKey',      // also accept `Authorization: ApiKey <key>`
}))
```

`query: 'api_key'` also accepts `?api_key=<key>`. Avoid it: URLs end up in logs, in
the browser history and in `Referer` headers.

The candidate key is read in priority order: header → `Authorization` scheme →
query param. Like JWT, `required` defaults to `true`; set it `false` to let
missing keys pass through. The wire-facing error is always `Invalid API key`.

## Exports

| Export | Kind | Purpose |
| --- | --- | --- |
| `jwtMiddleware` | middleware | Verify a bearer JWT (secret, public key, or JWKS). Attaches `ctx.jwt`. |
| `verifyJwt` | function | Verify a token outside the request pipeline. |
| `fetchJwks(url, ttlMs, opts?)` / `clearJwksCache` | function | JWKS fetch + cache control. `opts` takes `allowInsecureLocalJwks`. |
| `apiKeyMiddleware` | middleware | Authenticate via an API key (allow-list or validator). Attaches `ctx.apiKey`. |
| `IngeniumJwtKeyAlgMismatchError` | error | Thrown at construction on key/algorithm misconfiguration. |

### Types

`JwtAlgorithm`, `JwtHeader`, `JwtKey`, `JwtOptions`, `JwtSecret`,
`JwtSecretResolver`, `JwtTokenReader`, `JwtVerified`, `JwtLogger`,
`FetchJwksOptions` (JWT);
`ApiKeyOptions`, `ApiKeyValidator`, `ApiKeyLogger` (API key).

See the [Ingenium docs](https://www.npmjs.com/package/ingenium) for the full middleware contract.

## License

MIT
