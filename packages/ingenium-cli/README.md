# ingenium-cli

`ingenium`: the project scaffolder and Express migration tool for [Ingenium](../ingenium). Zero runtime dependencies.

## Requirements

- **Node.js >= 20**
- **Bun >= 1.1** as well, to run a project created with `--bun`
- The **`typescript`** package, 4.5 up to 6.x (TypeScript 7 ships no parser API), in the project you run `ingenium migrate`
  on (it is used as the parser, for JavaScript too)

## Install

```bash
npm install -g ingenium-cli
# or one-off
npx ingenium-cli new my-api
```

## Usage

```text
ingenium new <name> [--bun | --minimal] [--force]
ingenium migrate [dir] [--write] [--typescript=<path>]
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

### `ingenium migrate [dir]`

Moves an Express 4 or 5 app onto Ingenium. `dir` defaults to the current directory.

```bash
ingenium migrate            # report and unified diff, nothing is written
ingenium migrate --write    # apply the changes
```

The command works in two stages:

1. **A mechanical rewrite.** `express()` becomes `ingenium()`, routers become Ingenium
   routers, and every `(req, res, next)` handler and middleware is left as it is and
   wrapped, so that it keeps running behind the
   [compat shim](../ingenium-compat). Only code whose behaviour the rewrite keeps is
   touched. The rest is left exactly as it was and listed.
2. **A report.** What still has to be converted by hand to native handlers, with
   `file:line` and the section of the
   [migration guide](../../docs/migration-guide.md#automated-migration-ingenium-migrate)
   that shows how; what could not be converted; and where the migrated app answers
   differently from Express.

**The rule it keeps:** the migrated app may be stricter than the original, and is never
more permissive unless the report lists the code under "Needs a manual change" and the
command exits with `3`. Express runs middleware in the order it was registered; Ingenium
runs `app.use()` middleware first and picks the route by its path. Wherever the command
cannot show that a guard still runs before everything it ran before, it leaves the code
untouched. Untouched Express code fails on Ingenium instead of letting a request
through, so exit code `3` means the app is not ready to deploy. An app that is built in
a factory function, passed to other code, or registered on from several files is not
converted at all: the command says why and the move is a manual one.

| Flag                  | Effect                                                  |
| --------------------- | ------------------------------------------------------- |
| _(none)_              | Dry run: print the report and the diff.                 |
| `--write`             | Rewrite the files, add `express-bridge.{cjs,mjs,ts}` if the app needs it, add `ingenium` and `ingenium-compat` to `package.json`. Nothing is installed. |
| `--typescript=<path>` | TypeScript package to parse with, if the project has none. |

A second run changes nothing and prints what is left, so the report is also the to-do
list of the migration. Exit codes: `0` nothing left that needs a manual change, `1` the
command failed, `2` bad arguments, `3` the report lists code that needs a manual change.

The command only reads and writes below `dir`. It skips `node_modules`, build output
and dot folders, does not follow symbolic links in the tree, and stops with exit code
`1` if `dir` itself is reached through one. One thing is executed, also in a dry run:
the `typescript` package, which Node resolves from `dir` (its `node_modules`, linked or
not, then those of the folders above it). Run the command on a project whose
dependencies you trust, or pass `--typescript` with a compiler of your own. Details,
including what happens when the project changes while the command runs:
[`docs/api/cli.md`](../../docs/api/cli.md#ingenium-migrate-dir).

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

`ingenium migrate` is tested against real Express. Each app under
`test/fixtures/migrate/` is started twice, as written on Express and as migrated on
Ingenium, and both get the requests in its `requests.json`. A response may differ only
where the request names entries of the report that the command printed for that app,
and only in the fields those entries are about (`test/migrate-harness.ts`).

`test/fixtures/migrate/guards/` holds one small app per way of registering a guard,
with requests the guard has to stop, also under other spellings of the path
(`test/migrate-guards.test.ts`). Each must end in one of two ways: the migrated app
gives the same answers, or the command exits with `3`, names the code and leaves it
untouched. In both, a request that Express refused must not get an answer from the
migrated app that is not an error. When you find a shape that breaks this, add it
there first.
