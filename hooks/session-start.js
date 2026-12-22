#!/usr/bin/env node
/**
 * Antigravity `SessionStart` hook entrypoint.
 * Reads camelCase JSON on stdin, registers session baseline & replays orphans,
 * emits strict empty protojson `{}` on stdout.
 */

import { handleSessionStart, readStdinJson } from "../src/antigravity-runtime.js"

const event = readStdinJson()
const result = await handleSessionStart(event)
process.stdout.write(`${JSON.stringify(result)}\n`)
