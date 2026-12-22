#!/usr/bin/env node
/**
 * Offline renderer for BOTH DSH session logs (`session.v4.jsonl.zstd`) and
 * Antigravity transcripts (`transcript.jsonl` / `transcript_full.jsonl`).
 *
 * Touches no host, no network, and no bank.
 *
 *   node bin/selftest.js <log-or-transcript> [--from-seq=N] [--to-seq=N] [--exact] [--json]
 */

import { readFileSync } from "node:fs"
import { zstdDecompressSync } from "node:zlib"

import { extractDigest, statsLine } from "../src/digest.js"
import {
  extractAntigravityDigest,
  parseAntigravityJsonl,
  resolveTranscriptFile,
} from "../src/transcript-antigravity.js"

const USAGE = `usage: node bin/selftest.js <session.v4.jsonl.zstd|transcript.jsonl> [--from-seq=N] [--to-seq=N] [--exact] [--json]

  --from-seq=N   exclusive cursor: only events/steps with seq > N
  --to-seq=N     inclusive upper bound
  --exact        read the exact file given (do not auto-upgrade transcript.jsonl to transcript_full.jsonl)
  --json         print {format, file, header, stats, markdown} as JSON on stdout`

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

function fail(message, code = 1) {
  console.error(`[selftest] ${message}`)
  process.exit(code)
}

function readLogText(file) {
  let raw
  try {
    raw = readFileSync(file)
  } catch (error) {
    fail(`cannot read ${file}: ${error.message}`)
  }
  const compressed = raw.length >= 4 && ZSTD_MAGIC.every((byte, index) => raw[index] === byte)
  if (!compressed) return raw.toString("utf8")
  if (typeof zstdDecompressSync !== "function") {
    fail("this Node build lacks zlib.zstdDecompressSync (needs Node >= 22.15)", 2)
  }
  return zstdDecompressSync(raw).toString("utf8")
}

function numberArg(argv, flag) {
  const prefix = `--${flag}=`
  const found = argv.find((argument) => argument.startsWith(prefix))
  if (!found) return undefined
  const value = Number(found.slice(prefix.length))
  if (!Number.isFinite(value)) fail(`--${flag} expects a number`)
  return value
}

const argv = process.argv.slice(2)
const positional = argv.filter((argument) => !argument.startsWith("--"))
if (positional.length !== 1) {
  console.error(USAGE)
  process.exit(2)
}

const inputFile = argv.includes("--exact") ? positional[0] : resolveTranscriptFile(positional[0]) || positional[0]
const text = readLogText(inputFile)
const firstNonEmpty = text.split("\n").map((l) => l.trim()).find(Boolean)
if (!firstNonEmpty) fail("empty log file")

let firstObj
try {
  firstObj = JSON.parse(firstNonEmpty)
} catch {
  fail("first line is not JSON")
}

const afterSeq = numberArg(argv, "from-seq")
const toSeq = numberArg(argv, "to-seq")

let format
let header
let result

if (firstObj?.type === "session") {
  format = "dsh"
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean)
  const entries = lines.map((line, i) => {
    try {
      return JSON.parse(line)
    } catch {
      fail(`line ${i + 1} is not JSON`)
    }
  })
  const [hdr, ...events] = entries
  header = { id: hdr.id, cwd: hdr.cwd, createdAt: hdr.createdAt }
  const withSeq = events.filter((event) => event && typeof event.seq === "number")
  result = extractDigest(withSeq, { afterSeq, toSeq })
} else {
  format = "antigravity"
  const entries = parseAntigravityJsonl(text)
  header = { file: inputFile, steps: entries.length }
  result = extractAntigravityDigest(entries, { afterSeq, toSeq })
}

if (argv.includes("--json")) {
  console.log(
    JSON.stringify(
      {
        format,
        file: inputFile,
        header,
        stats: result.stats,
        markdown: result.markdown,
      },
      null,
      2
    )
  )
} else {
  process.stdout.write(result.markdown ? `${result.markdown}\n` : "")
  console.error(`format=${format} file=${inputFile} stats: ${statsLine(result.stats)}`)
}
