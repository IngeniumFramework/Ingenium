# `ingenium-cli`

Project scaffolder. Zero runtime dependencies — only Node built-ins. Lives in [`packages/ingenium-cli`](../../packages/ingenium-cli).

## Install

```sh
npm install -g ingenium-cli
```

Or run on demand without installing:

```sh
npx ingenium-cli new my-api
```

**Requires Node 20+.** Projects made with `--bun` also need Bun 1.1 or later.

## Usage

```sh
ingenium new <name> [--bun | --minimal] [--force]
ingenium routes
ingenium --version
ingenium --help
```

### `ingenium new <name>`

Scaffold a new Ingenium project at `./<name>`. The name is also the package name, so npm's rules apply: lowercase letters, digits, `-`, `_` and `.`, starting with a letter or digit. `@scope/name` works; a path such as `../api` does not. Names that Windows cannot use for a folder (`con`, `nul`, `com1`, also as `con.txt`) and names that end in a dot are refused on every platform.

The command stops before it writes anything if `./<name>` or the `@scope` folder is a symbolic link.

| Flag | Effect |
|---|---|
| `--minimal` | Bare hello-world template (10-line `src/index.ts`). |
| `--bun` | Bun.serve adapter template (`ingenium-bun`). |
| `--force` | Write into a directory that is not empty. Template files are replaced, other files are kept. |

Without `--bun` or `--minimal`, the default template is used. The two cannot be combined.

Templates available (in `packages/ingenium-cli/src/templates/`):

- `default` — logger, sub-router and error handler: `package.json`, `tsconfig.json`, `.gitignore`, `src/index.ts`, `README.md`.
- `minimal` — same skeleton with a tiny hello-world `src/index.ts`.
- `bun` — Bun.serve variant wired through `BunAdapter`.

The server listens on port 3000, or on `$PORT` when that is set.

### `ingenium routes`

Placeholder: prints a "not implemented" notice. Will print the registered route table once the route-introspection API ships.

### `ingenium --version` / `ingenium -v`

Prints the CLI version (read from its own `package.json`).

### `ingenium --help` / `ingenium -h`

Prints the help banner.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | Scaffold failed (filesystem error, invalid project name, target not empty without `--force`, target is a symbolic link). |
| `2` | Bad arguments: unknown command or option, missing name, `--bun` with `--minimal`. |

## Examples

```sh
ingenium new my-api                      # default template
ingenium new my-bun-api --bun            # Bun.serve adapter
ingenium new tiny --minimal              # minimal hello-world
ingenium new my-api --force              # write into an existing dir
```

After scaffolding, the CLI prints `Next steps:` with the commands to install and start the project (`bun` commands for `--bun`).
