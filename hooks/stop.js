#!/usr/bin/env node
/**
 * Antigravity `Stop` hook entrypoint.
 * Reads camelCase JSON on stdin, extracts new decision-layer turns from the
 * conversation transcript, appends them to Hindsight if opted-in, and emits
 * strict Stop hook protojson `{"decision":"allow"}` on stdout.
 */

import { handleStop, readStdinJson } from "../src/antigravity-runtime.js"

const event = readStdinJson()
const result = await handleStop(event)
process.stdout.write(`${JSON.stringify(result)}\n`)
