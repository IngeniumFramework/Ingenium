# ingenium-cli

`ingenium`: the project scaffolder for [Ingenium](../ingenium). Zero runtime dependencies.

## Requirements

- **Node.js >= 20**
- **Bun >= 1.1** as well, to run a project created with `--bun`

## Install

```bash
npm install -g ingenium-cli
# or one-off
npx ingenium-cli new my-api
```

## Usage

```text
ingenium new <name> [--bun | --minimal] [--force]
ingenium routes
ingenium --version
ingenium --help
```

### `ingenium new <name>`

Scaffolds a new Ingenium project at `./<name>`.

`<name>` becomes both the directory and the package name, so it follows npm's
rules: lowercase letters, digits, `-`, `_` and `.`, starting with a letter or
digit (`@scope/name` works too). Paths such as `../api` are rejected, and so
are names Windows cannot use for a folder on any platform: device names (`con`,
`nul`, `aux`, `prn`, `com1`, `lpt1`, also with an extension such as `con.txt`)
and names that end in a dot.

| Flag        | Effect                                                  |
| ----------- | ------------------------------------------------------- |
| _(none)_    | Full Express-like template (logger, JSON, sub-router, error handler). |
| `--minimal` | Bare hello-world (~10 lines).                           |
| `--bun`     | Same as default but wired through `ingenium-bun`.       |
| `--force`   | Write into a non-empty directory. Template files are replaced, other files are kept. |

Examples:

```bash
ingenium new my-api
ingenium new my-api --minimal
ingenium new my-api --bun
ingenium new my-api --force
```

Without `--force` the target must not exist or must be empty. `--bun` and
`--minimal` cannot be combined, and unknown options are an error. Exit codes:
`0` success, `1` scaffolding failed, `2` bad arguments.

`ingenium new` only writes below the current directory. When `./<name>` or the
`@scope` folder of a scoped name is a symbolic link, wherever it points, the
command stops with exit code `1` before writing anything: create the project at
the real path instead. With `--force` it also stops at a link inside the target
that a template file would be written through; template files before that one
have been replaced by then.

The generated project includes:

- `package.json`: depends on the `ingenium` release that matches the CLI
  (`~<cli version>`, so patch releases are picked up). `default`/`minimal` use
  `tsx` for `dev`/`start`; `--bun` adds `ingenium-bun` and uses `bun --watch` /
  `bun`. All templates have a `typecheck` script.
- `tsconfig.json` (strict; `NodeNext` for default/minimal, `Bundler` + `bun`
  types for `--bun`)
- `src/index.ts` (template-specific entrypoint)
- `.gitignore` (covers `.env` files)
- `README.md`

The generated server listens on port 3000, or on `$PORT` when it is set.

### `ingenium routes`

Placeholder. Will print the project's route table once the route introspection API lands.

### `ingenium --version` / `-v`

Prints the CLI version.

### `ingenium --help` / `-h`

Prints usage.

## Development

```bash
npm run build      # src/ -> dist/cli.js, also run by npm pack / npm publish
npm run typecheck
npm test
```

The package ships compiled JavaScript because Node does not strip types for
files under `node_modules`. The tests therefore pack the CLI, install the
tarball and run the installed command, then type-check and start the generated
projects. Set `BUN_BIN` (or have `bun` on `PATH`) to include the Bun template.
