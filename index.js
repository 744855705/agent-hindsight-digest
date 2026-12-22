/**
 * agent-hindsight-digest — DeepSeek Harness (DSH) host-plane Cordis plugin.
 *
 * Shares the decision-layer digest rules, official opt-in gate, and Hindsight
 * HTTP client with the Antigravity hook runtime (`hooks/stop.js`).
 *
 * At every turn boundary it takes events appended since the session cursor,
 * keeps only the decision layer (user text, assistant text, ask exchanges),
 * appends to `conversation:<sessionId>` with `update_mode: "append"`, and
 * advances the cursor only after the write succeeded.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { extractDigest } from "./src/digest.js"
import {
  bankFor as sharedBankFor,
  branchFor,
  buildPayload as sharedBuildPayload,
  canWriteToServer,
  operationId,
  postRetain,
  redact,
} from "./src/hindsight-client.js"
import {
  applyBankAndPathOverrides,
  isOptedIn,
  meetsGitRepoRequirement,
  readOfficialConfig,
  resolveOfficialConfig,
  sharedConfigFile,
} from "./src/official-gate.js"

export const name = "hindsight-digest"
export { branchFor, operationId }

/** Sessions that predate this process are history, not input (no backfill). */
const BOOT_AT = Date.now()

const HARNESS = "dsh"
const STATE_VERSION = 2
const MAX_STATE_SESSIONS = 200

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

function stateFile() {
  return path.join(dshHome(), "hindsight-digest", "state.json")
}

// ---------------------------------------------------------------------------
// logging — never echo the token, never throw
// ---------------------------------------------------------------------------

function logError(where, error, config) {
  try {
    console.error(`[hindsight-digest] ${where}: ${redact(error?.message ?? error, config)}`)
  } catch {
    /* a log line must never fail a hook */
  }
}

function logWarn(message) {
  try {
    console.warn(`[hindsight-digest] ${message}`)
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

let obsoleteIntervalWarned = false
function noteObsoleteInterval(merged) {
  if (obsoleteIntervalWarned || !("flushIntervalMinutes" in merged)) return
  obsoleteIntervalWarned = true
  logWarn("flushIntervalMinutes is no longer used (writes happen every turn); ignoring it")
}

/** The official plugin's raw config: env, then file, then `harnesses.dsh`. */
export function upstreamConfig() {
  return readOfficialConfig(sharedConfigFile(), HARNESS)
}

/**
 * Resolve the effective configuration identically to the official plugin.
 * Re-read on every turn so changes take effect without restarting DSH.
 */
export function resolveConfig() {
  const raw = upstreamConfig()
  noteObsoleteInterval(raw)
  return resolveOfficialConfig(raw)
}

export function bankFor(cwd, config) {
  return sharedBankFor(cwd, config, HARNESS, logWarn)
}

// ---------------------------------------------------------------------------
// state — `~/.dsh/hindsight-digest/state.json`
// ---------------------------------------------------------------------------

let state
let stateLoadAttempted = false

function loadState() {
  if (stateLoadAttempted) return state
  stateLoadAttempted = true
  const parsed = readJsonFile(stateFile())
  state = {
    version: STATE_VERSION,
    bootAt: new Date(BOOT_AT).toISOString(),
    ...(parsed && typeof parsed.upstreamRetain === "string" ? { upstreamRetain: parsed.upstreamRetain } : {}),
    sessions: parsed && typeof parsed.sessions === "object" && parsed.sessions ? parsed.sessions : {},
  }
  return state
}

function pruneState() {
  const entries = Object.entries(state.sessions)
  if (entries.length <= MAX_STATE_SESSIONS) return
  entries
    .sort((left, right) => String(right[1]?.updatedAt ?? "").localeCompare(String(left[1]?.updatedAt ?? "")))
    .slice(MAX_STATE_SESSIONS)
    .forEach(([sessionId]) => delete state.sessions[sessionId])
}

function saveState() {
  try {
    const file = stateFile()
    mkdirSync(path.dirname(file), { recursive: true })
    pruneState()
    const temporary = `${file}.tmp-${process.pid}`
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`)
    renameSync(temporary, file)
  } catch (error) {
    logWarn(`state not persisted (${redact(error?.message ?? error)}); continuing in memory`)
  }
}

// ---------------------------------------------------------------------------
// host accessors
// ---------------------------------------------------------------------------

export async function sessionEvents(session) {
  if (session && typeof session.readEvents === "function") {
    try {
      const events = await session.readEvents()
      if (Array.isArray(events)) return events
    } catch {
      /* fall through */
    }
  }
  if (session && typeof session.snapshotEvents === "function") {
    try {
      const snapshot = session.snapshotEvents()
      if (Array.isArray(snapshot)) return snapshot
    } catch {
      /* fall through */
    }
  }
  if (session && Array.isArray(session.events)) return session.events
  return undefined
}

let contractWarned = false
function warnContractOnce() {
  if (contractWarned) return
  contractWarned = true
  logWarn("host contract mismatch (no session.readEvents()/snapshotEvents()/session.events) — going idle")
}

// ---------------------------------------------------------------------------
// flush
// ---------------------------------------------------------------------------

function buildPayload(config, bank, sessionId, digest, batch, branch) {
  const fromSeq = batch[0].seq
  const toSeq = batch[batch.length - 1].seq
  let lastTime = Date.now()
  for (let index = batch.length - 1; index >= 0; index -= 1) {
    if (typeof batch[index].time === "number") {
      lastTime = batch[index].time
      break
    }
  }
  return sharedBuildPayload(config, bank, sessionId, digest, {
    fromSeq,
    toSeq,
    lastTime,
    harness: HARNESS,
    branch,
  })
}

function sessionOf(target) {
  if (!target) return undefined
  return target.session ?? target
}

let upstreamRetainWarned = false

function warnUpstreamRetain() {
  if (upstreamRetainWarned) return
  upstreamRetainWarned = true
  logWarn(
    "the official hindsight plugin has session write-back ON (retainSessions) — set retainSessions: false or the two writers will fight over conversation:<sessionId>"
  )
  try {
    loadState().upstreamRetain = new Date().toISOString()
    saveState()
  } catch {
    /* best effort */
  }
}

export async function flushSession(target) {
  const baseConfig = resolveConfig()
  if (baseConfig.disabled || !baseConfig.apiUrl) return
  if (baseConfig.retainSessions) warnUpstreamRetain()

  const session = sessionOf(target)
  const sessionId = session?.header?.id
  if (typeof sessionId !== "string" || !sessionId) return
  if (session.header.origin === "subagent") return

  const events = await sessionEvents(session)
  if (!events) {
    warnContractOnce()
    return
  }

  const inherited = Number.isFinite(session.inheritedEventCount) ? session.inheritedEventCount : 0
  const own = events.filter((event) => event && typeof event.seq === "number" && event.seq >= inherited)
  if (own.length === 0) return

  const cwd = session.header.cwd || process.cwd()
  const sessions = loadState().sessions
  let record = sessions[sessionId]
  if (!record || typeof record.seq !== "number") {
    let cursor = inherited - 1
    for (const event of own) {
      if (typeof event.time === "number" && event.time < BOOT_AT && event.seq > cursor) cursor = event.seq
    }
    record = sessions[sessionId] = {
      seq: cursor,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      writes: 0,
      cwd,
    }
    if (cursor >= inherited) record.skippedBackfill = true
    saveState()
  }

  record.cwd = cwd

  if (!isOptedIn(baseConfig, cwd) || !meetsGitRepoRequirement(baseConfig, cwd)) {
    for (const event of own) {
      if (event.seq > record.seq) record.seq = event.seq
    }
    delete record.pending
    record.updatedAt = new Date().toISOString()
    saveState()
    return
  }

  const derivedBank = bankFor(cwd, baseConfig)
  if (!derivedBank) return
  const { cfg: config, bankId: bank } = applyBankAndPathOverrides(baseConfig, derivedBank, cwd)
  if (!canWriteToServer(config)) return

  const branch = branchFor(cwd)
  record.bank = bank

  if (record.pending) {
    const replayed = await postRetain(config, bank, record.pending, logError)
    if (!replayed) return
    record.seq = record.pending.toSeq
    record.updatedAt = new Date().toISOString()
    record.writes = (record.writes ?? 0) + 1
    delete record.pending
    saveState()
  }

  const batch = own.filter((event) => event.seq > record.seq)
  if (batch.length === 0) return

  const digest = extractDigest(batch)
  if (!digest.segments.some((segment) => segment.role === "user")) {
    record.seq = batch[batch.length - 1].seq
    record.updatedAt = new Date().toISOString()
    saveState()
    return
  }

  const payload = buildPayload(config, bank, sessionId, digest, batch, branch)
  const written = await postRetain(config, bank, payload, logError)
  record.updatedAt = new Date().toISOString()
  if (!written) {
    record.pending = payload
    saveState()
    return
  }
  record.seq = payload.toSeq
  record.writes = (record.writes ?? 0) + 1
  record.documentId = payload.item.document_id
  saveState()
  await replayOrphans(sessionId)
}

let replayingOrphans = false
let orphanCwdWarned = false

export async function replayOrphans(currentSessionId) {
  if (replayingOrphans) return
  const baseConfig = resolveConfig()
  if (baseConfig.disabled || !baseConfig.apiUrl) return
  replayingOrphans = true
  try {
    const sessions = loadState().sessions
    for (const [sessionId, record] of Object.entries(sessions)) {
      if (sessionId === currentSessionId) continue
      const pending = record?.pending
      if (!pending) continue
      const storedBank = typeof record.bank === "string" && record.bank ? record.bank : ""
      if (!storedBank) {
        logWarn(`pending write for ${sessionId} has no recorded bank (pre-0.3.1 state); leaving it alone`)
        continue
      }
      const cwd = typeof record.cwd === "string" && record.cwd ? record.cwd : undefined
      if (
        cwd
          ? !isOptedIn(baseConfig, cwd) || !meetsGitRepoRequirement(baseConfig, cwd)
          : baseConfig.optInOnly || baseConfig.requireGitRepo
      ) {
        if (!cwd && !orphanCwdWarned) {
          orphanCwdWarned = true
          logWarn(`skipping pending write for ${sessionId}: no cwd recorded and optInOnly is on`)
        }
        continue
      }
      const { cfg: config, bankId: bank } = applyBankAndPathOverrides(baseConfig, storedBank, cwd)
      if (!canWriteToServer(config)) continue
      if (!(await postRetain(config, bank, pending, logError))) continue
      record.seq = pending.toSeq
      record.updatedAt = new Date().toISOString()
      record.writes = (record.writes ?? 0) + 1
      delete record.pending
      saveState()
    }
  } catch (error) {
    logError("orphan replay", error, baseConfig)
  } finally {
    replayingOrphans = false
  }
}

const inFlight = new Map()

export function flush(target) {
  const sessionId = sessionOf(target)?.header?.id
  if (typeof sessionId !== "string" || !sessionId) return Promise.resolve()
  const running = inFlight.get(sessionId)
  if (running) {
    running.again = true
    return running.promise
  }
  const entry = { again: false, promise: undefined }
  entry.promise = (async () => {
    try {
      do {
        entry.again = false
        await flushSession(target)
      } while (entry.again)
    } catch (error) {
      logError("flush", error, resolveConfig())
    } finally {
      inFlight.delete(sessionId)
    }
  })()
  inFlight.set(sessionId, entry)
  return entry.promise
}

// ---------------------------------------------------------------------------
// plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  if (!ctx || typeof ctx.on !== "function") {
    logWarn("ctx.on is unavailable — plugin disabled")
    return
  }
  loadState()
  void replayOrphans(undefined)

  ctx.on("agent/turn-stopping", async ({ agent }) => {
    try {
      await flush(agent)
    } catch (error) {
      logError("turn-stopping", error, resolveConfig())
    }
  })
  ctx.on("session/event", (session, event) => {
    if (!event || event.type !== "turn/end") return
    void flush(session).catch((error) => logError("turn/end flush", error, resolveConfig()))
  })
  ctx.on("agent/disposed", ({ agent }) => {
    return flush(agent).catch((error) => logError("disposed flush", error, resolveConfig()))
  })
}

export default { name, apply }
