# `ingenium-cli`

Project scaffolder and Express migration tool. Zero runtime dependencies: only Node built-ins. Lives in [`packages/ingenium-cli`](../../packages/ingenium-cli).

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
ingenium migrate [dir] [--write] [--typescript=<path>]
ingenium routes
ingenium --version
ingenium --help
```

An option that belongs to another command, such as `ingenium new x --write`, is an error.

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

### `ingenium migrate [dir]`

Moves the Express 4 or 5 app in `dir` (default: the current directory) onto Ingenium.
What it rewrites, what it leaves for you and what it does not preserve is in the
[migration guide](../migration-guide.md#automated-migration-ingenium-migrate).

Without `--write` the command is a dry run: it prints the report and a unified diff of
every file it would change, and touches nothing.

| Flag | Effect |
|---|---|
| `--write` | Apply the changes: rewrite the source files, add the `express-bridge` module if the app needs it, add `ingenium` and `ingenium-compat` to `dependencies` in `package.json`. |
| `--typescript=<path>` | The TypeScript package to parse with: a path to `node_modules/typescript`. Only needed when the project has none. |

Running it a second time changes nothing. It prints the same report without the parts
that are done, so it doubles as the to-do list of the migration.

**It needs TypeScript, 4.5 up to 6.x (TypeScript 7 ships no parser API; the command says so and asks for an older one).** The sources are parsed, JavaScript included, with
the `typescript` package, which the CLI does not ship (it has no dependencies). The command
looks for it in the project, the way Node resolves `require('typescript')` from `dir`,
and then next to the CLI itself. If neither has it, install it in the project
(`npm install --save-dev typescript`) or pass `--typescript`. The compiler found this
way is loaded and run, so point the command only at a project whose `node_modules` you
trust, as you would with `npx tsc`.

**What it reads and writes.**

- Only files below `dir`: `.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`, and `package.json`.
- Not `node_modules`, `bower_components`, `jspm_packages`, `dist`, `build`, `out`,
  `coverage`, folders whose name starts with a dot, declaration files, or files over 2 MiB.
- Symbolic links are never followed. A link inside the tree is named in the report and
  skipped. If `dir` is a link, or a folder between the current directory and `dir` is
  one, the command stops with exit code `1`.
- An import that leads out of `dir` (`require('../shared/router')`) is not read. What it
  brings in is wrapped and listed for review.
- With `--write`, a file is opened without following links and is only overwritten if
  it still holds what was read. The command never deletes a file, never removes
  `express` from `package.json`, and never runs an install.
- A file with a syntax error is reported and skipped as a whole.

### `ingenium routes`

Placeholder: prints a "not implemented" notice. Will print the registered route table once the route-introspection API ships.

### `ingenium --version` / `ingenium -v`

Prints the CLI version (read from its own `package.json`).

### `ingenium --help` / `ingenium -h`

Prints the help banner.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. For `migrate`: nothing was left that needs a manual change (with or without `--write`). |
| `1` | The command failed. `new`: filesystem error, invalid project name, target not empty without `--force`, target is a symbolic link. `migrate`: no such folder, the folder is reached through a symbolic link, TypeScript not found, a file changed while the command ran, `express-bridge` exists and is not the command's own. Nothing is written when `migrate` fails before its first write. |
| `2` | Bad arguments: unknown command or option, an option of another command, missing name, `--bun` with `--minimal`, `--typescript` without a path. |
| `3` | `migrate` only: the report lists code that needs a manual change. With `--write`, everything else was converted and written. |

## Examples

```sh
ingenium new my-api                      # default template
ingenium new my-bun-api --bun            # Bun.serve adapter
ingenium new tiny --minimal              # minimal hello-world
ingenium new my-api --force              # write into an existing dir
ingenium migrate                         # report and diff for the app in .
ingenium migrate ./server --write        # convert the app in ./server
```

After scaffolding, the CLI prints `Next steps:` with the commands to install and start the project (`bun` commands for `--bun`).
