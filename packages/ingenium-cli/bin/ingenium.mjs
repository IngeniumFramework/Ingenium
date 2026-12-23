#!/usr/bin/env node
// Entry for the `ingenium` command. Loads the compiled CLI.
//
// This used to spawn `node --experimental-strip-types src/cli.ts`, but Node
// refuses to strip types for any file under node_modules, so every installed
// copy failed at startup. The tarball therefore ships plain JavaScript.
import '../dist/cli.js'
