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

**The rule it keeps:** the migrated app may be stricter than the original, and is never
more permissive unless the report lists the code under "Needs a manual change" and the
command exits with `3`. Where the command cannot show that every middleware still runs
before everything it ran before in Express, it leaves the code untouched and says so.
Code that is left untouched does not run on Ingenium: it fails with an error instead of
letting a request through. Exit code `3` therefore means that the app is not ready to
deploy. See [the rule](../migration-guide.md#the-rule-the-command-keeps) for what
follows from it.

Without `--write` the command is a dry run: it prints the report and a unified diff of
every file it would change, and writes nothing.

| Flag | Effect |
|---|---|
| `--write` | Apply the changes: rewrite the source files, add the `express-bridge` module if the app needs it, add `ingenium` and `ingenium-compat` to `dependencies` in `package.json`. |
| `--typescript=<path>` | The TypeScript package to parse with: a path to `node_modules/typescript`. Only needed when the project has none. |

Running it a second time changes nothing. It prints the same report without the parts
that are done, so it doubles as the to-do list of the migration.

**It needs TypeScript, 4.5 up to 6.x** (TypeScript 7 ships no parser API; the command
says so and asks for an older one). The sources are parsed, JavaScript included, with
the `typescript` package, which the CLI does not ship (it has no dependencies).

**What it executes.** One thing: the TypeScript compiler it finds, in its own process,
in a dry run as much as with `--write`. Where it looks:

1. With `--typescript=<path>`: that folder and nowhere else.
2. Otherwise the way Node resolves `require('typescript')` from `dir`: first
   `dir/node_modules/typescript`, then `node_modules/typescript` in each folder above
   `dir`, up to the root of the disk. Symbolic links are followed here, as Node follows
   them: a `node_modules` that is a link, or a linked package as pnpm makes them, leads
   to wherever it points.
3. If the project has none: the same lookup from the folder the CLI is installed in.

Of the package found, `package.json` is read to check the version, and then its main
file is loaded. Loading it runs it. So run the command only on a project whose
`node_modules`, and whose parent folders, you trust, as you would with `npx tsc`. Pass
`--typescript` with a compiler of your own to make the command load nothing from the
project. No file of the project itself is executed: not its sources, not its config
files, not the scripts in its `package.json`. No package manager is run.

**What it reads and writes.**

- Only files below `dir`: `.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`, and `package.json`.
- Not `node_modules`, `bower_components`, `jspm_packages`, `dist`, `build`, `out`,
  `coverage`, folders whose name starts with a dot, declaration files, or files over 2 MiB.
- Apart from the lookup of `typescript` above, symbolic links are not followed. A link
  inside the tree is named in the report and skipped. If `dir` is a link, or a folder
  between the current directory and `dir` is one, the command stops with exit code `1`.
- An import that leads out of `dir` (`require('../shared/router')`) is not read. What it
  brings in is unknown to the command, so the code that uses it is not converted.
- With `--write`, a file is opened without following links and is only overwritten if
  it still holds what was read. The command never deletes a file of the project, never
  removes `express` from `package.json`, and never runs an install.
- `express-bridge.*` is the one file the command creates. Its first line holds a digest
  of the rest. A later run replaces the file only if it is still what the command
  wrote. If it was edited, the command leaves it alone, reports `BRIDGE_EDITED` and
  exits with `3`.
- A file that does not parse, or that the command cannot analyse, is reported and
  skipped as a whole. The run goes on with the other files.

**If the project changes while the command runs.** A folder that is swapped for a
symbolic link in the middle of a run could send a read or a write to another part of
the disk. For every file the command therefore checks, immediately before it opens the
file and again on the open handle, that the folder is still the real folder below
`dir` and that the handle is on the file in it (same device and inode). Content is
read or written only through a handle that passed. This narrows the race; it does not
close it. Node has no way to open a file relative to a folder that is held open, so a
process that swaps the folder in and out between the individual checks can still get
through, and when a new `express-bridge` file is created the (empty) file exists before
the check can run; it is removed again if it turns out to be outside `dir`. Do not run
the command on a folder that another user, or a process you do not trust, can write to.

**The output.** File names, the `express` range of `package.json` and the lines of
source that the report and the diff quote come from the project. Control characters,
ANSI escape sequences, the Unicode line separators and the characters that change the
direction of text are printed as `\xNN` or `\uNNNN`. The diff is therefore for reading:
a line that held such a character does not apply with `patch`. Use `--write`.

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
| `1` | The command failed. `new`: filesystem error, invalid project name, target not empty without `--force`, target is a symbolic link. `migrate`: no such folder, the folder is reached through a symbolic link, TypeScript not found or not usable, a file changed or a folder became a link while the command ran, a file named `express-bridge` exists that is not the command's own. Nothing is written when `migrate` fails before its first write. |
| `2` | Bad arguments: unknown command or option, an option of another command, missing name, `--bun` with `--minimal`, `--typescript` without a path. |
| `3` | `migrate` only: the report lists code that needs a manual change. With `--write`, what could be converted safely was written; the code that is listed was left as it was and fails on Ingenium until it is ported, and an app the command could not follow was not touched at all. Do not deploy before this is `0`. |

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
