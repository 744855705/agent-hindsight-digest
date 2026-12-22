/**
 * Antigravity short-lived hook runtime for `SessionStart` and `Stop`.
 *
 * Designed for Antigravity's native plugin architecture:
 *   - Reads camelCase JSON payload from stdin, writes strict protojson to stdout
 *   - Uses `workspacePaths[0] || cwd` identically to official `antigravity-hook.js`
 *   - Uses `HARNESS = "antigravity-cli"` so shared `~/.hindsight/coding-agent.json`
 *     layers (`harnesses["antigravity-cli"]`, `optInOnly`, `optInPaths`,
 *     `mapPathToBank`, `requireGitRepo`, `paths`, `banks`, `retainSessions`)
 *     match the official reader 1-for-1
 *   - Stores per-session state atomically under `$PLUGIN_DATA/sessions/`
 *     (fallback `~/.hindsight/agent-hindsight-digest/sessions/`) so concurrent
 *     conversations never clobber each other
 *   - Never backfills pre-install history (`meta.json` `installedAt` baseline)
 *   - Always fails open and never leaks `apiToken` to logs
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { bankFor, branchFor, buildPayload, canWriteToServer, postRetain, redact } from "./hindsight-client.js"
import {
  applyBankAndPathOverrides,
  isOptedIn,
  meetsGitRepoRequirement,
  readOfficialConfig,
  resolveOfficialConfig,
  sharedConfigFile,
} from "./official-gate.js"
import { extractAntigravityDigest, readAntigravityTranscriptFile } from "./transcript-antigravity.js"

export const HARNESS = "antigravity-cli"
const STATE_VERSION = 2
const MAX_STATE_SESSIONS = 200

// ---------------------------------------------------------------------------
// storage paths
// ---------------------------------------------------------------------------

export function dataDir() {
  return (
    process.env.AGENT_HINDSIGHT_DIGEST_DATA ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".hindsight", "agent-hindsight-digest")
  )
}

function sessionsDir() {
  return path.join(dataDir(), "sessions")
}

function metaFile() {
  return path.join(dataDir(), "meta.json")
}

function logFile() {
  return path.join(dataDir(), "hook.log")
}

function safeSessionFilename(conversationId) {
  return encodeURIComponent(String(conversationId)).replace(/%/g, "_") + ".json"
}

function sessionFile(conversationId) {
  return path.join(sessionsDir(), safeSessionFilename(conversationId))
}

// ---------------------------------------------------------------------------
// logging — stderr + file, never stdout, never echoes token, never throws
// ---------------------------------------------------------------------------

function appendLog(level, message, config) {
  const line = `${new Date().toISOString()} ${level} [agent-hindsight-digest] ${redact(message, config)}\n`
  try {
    mkdirSync(dataDir(), { recursive: true })
    appendFileSync(logFile(), line)
  } catch {
    /* ignore */
  }
  if (level === "ERROR" || level === "WARN") {
    try {
      process.stderr.write(`[agent-hindsight-digest] ${redact(message, config)}\n`)
    } catch {
      /* ignore */
    }
  }
}

function logError(where, error, config) {
  appendLog("ERROR", `${where}: ${error?.message ?? error}`, config)
}

function logWarn(message, config) {
  appendLog("WARN", message, config)
}

// ---------------------------------------------------------------------------
// atomic JSON helpers & baseline metadata
// ---------------------------------------------------------------------------

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
  renameSync(tmp, file)
}

export function loadOrInitMeta(now = Date.now()) {
  const file = metaFile()
  const existing = readJsonFile(file)
  if (existing && typeof existing.installedAt === "string" && Number.isFinite(Date.parse(existing.installedAt))) {
    return existing
  }
  const meta = {
    version: STATE_VERSION,
    installedAt: new Date(now).toISOString(),
  }
  try {
    writeJsonAtomic(file, meta)
  } catch {
    /* continue in memory */
  }
  return meta
}

function saveMeta(meta) {
  try {
    writeJsonAtomic(metaFile(), meta)
  } catch {
    /* best effort */
  }
}

export function loadSessionRecord(conversationId) {
  return readJsonFile(sessionFile(conversationId))
}

export function saveSessionRecord(conversationId, record) {
  try {
    writeJsonAtomic(sessionFile(conversationId), {
      version: STATE_VERSION,
      conversationId,
      ...record,
    })
    pruneSessions()
  } catch (error) {
    logWarn(`state not persisted (${error?.message ?? error})`)
  }
}

function pruneSessions() {
  const dir = sessionsDir()
  if (!existsSync(dir)) return
  let files
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"))
  } catch {
    return
  }
  if (files.length <= MAX_STATE_SESSIONS) return
  const ranked = files
    .map((name) => {
      const full = path.join(dir, name)
      const parsed = readJsonFile(full)
      return { full, updatedAt: String(parsed?.updatedAt ?? ""), hasPending: Boolean(parsed?.pending) }
    })
    .filter((entry) => !entry.hasPending)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  // Prune oldest non-pending sessions beyond cap
  for (const stale of ranked.slice(MAX_STATE_SESSIONS)) {
    try {
      renameSync(stale.full, `${stale.full}.pruned`)
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

export function upstreamConfig() {
  return readOfficialConfig(sharedConfigFile(), HARNESS)
}

export function resolveConfig() {
  return resolveOfficialConfig(upstreamConfig())
}

export function antigravityCwd(ev) {
  if (Array.isArray(ev?.workspacePaths) && typeof ev.workspacePaths[0] === "string" && ev.workspacePaths[0]) {
    return ev.workspacePaths[0]
  }
  if (typeof ev?.cwd === "string" && ev.cwd) return ev.cwd
  return undefined
}

function isSubagentEvent(ev) {
  return Boolean(ev?.isSubagent || ev?.parentConversationId || ev?.origin === "subagent")
}

// ---------------------------------------------------------------------------
// orphan replay across sessions
// ---------------------------------------------------------------------------

export async function replayOrphans(currentConversationId) {
  const baseConfig = resolveConfig()
  if (baseConfig.disabled || !baseConfig.apiUrl) return 0
  const dir = sessionsDir()
  if (!existsSync(dir)) return 0
  let files
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"))
  } catch {
    return 0
  }
  let replayedCount = 0
  for (const name of files) {
    const full = path.join(dir, name)
    const record = readJsonFile(full)
    if (!record || !record.pending) continue
    const conversationId = record.conversationId
    if (!conversationId || conversationId === currentConversationId) continue
    const storedBank = typeof record.bank === "string" && record.bank ? record.bank : ""
    if (!storedBank) continue
    const cwd = typeof record.cwd === "string" && record.cwd ? record.cwd : undefined
    if (cwd ? !isOptedIn(baseConfig, cwd) || !meetsGitRepoRequirement(baseConfig, cwd) : baseConfig.optInOnly || baseConfig.requireGitRepo) {
      continue
    }
    const { cfg: effective, bankId } = applyBankAndPathOverrides(baseConfig, storedBank, cwd)
    if (!canWriteToServer(effective)) continue
    const ok = await postRetain(effective, bankId, record.pending, logError)
    if (!ok) continue
    record.seq = record.pending.toSeq
    record.updatedAt = new Date().toISOString()
    record.writes = (record.writes ?? 0) + 1
    delete record.pending
    saveSessionRecord(conversationId, record)
    replayedCount += 1
  }
  return replayedCount
}

// ---------------------------------------------------------------------------
// hook handlers
// ---------------------------------------------------------------------------

export async function handleSessionStart(ev) {
  try {
    loadOrInitMeta()
    const conversationId = ev?.conversationId
    if (typeof conversationId === "string" && conversationId && !isSubagentEvent(ev)) {
      const existing = loadSessionRecord(conversationId)
      if (!existing) {
        saveSessionRecord(conversationId, {
          seq: -1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          writes: 0,
          cwd: antigravityCwd(ev),
        })
      }
    }
    await replayOrphans(conversationId)
  } catch (error) {
    logError("SessionStart", error, resolveConfig())
  }
  return {}
}

export async function handleStop(ev) {
  const baseConfig = resolveConfig()
  try {
    const meta = loadOrInitMeta()
    const installedAtMs = Date.parse(meta.installedAt)

    if (baseConfig.disabled || !baseConfig.apiUrl) return { decision: "allow" }

    if (baseConfig.retainSessions) {
      if (!meta.upstreamRetain) {
        logWarn(
          "official hindsight plugin has retainSessions ON — set retainSessions: false in ~/.hindsight/coding-agent.json to prevent duplicate writes to conversation:<id>",
          baseConfig
        )
        meta.upstreamRetain = new Date().toISOString()
        saveMeta(meta)
      }
    }

    const conversationId = ev?.conversationId
    if (typeof conversationId !== "string" || !conversationId) return { decision: "allow" }
    if (isSubagentEvent(ev)) return { decision: "allow" }

    const cwd = antigravityCwd(ev)
    if (!cwd) return { decision: "allow" }

    const { entries } = readAntigravityTranscriptFile(ev?.transcriptPath)
    if (entries.length === 0) return { decision: "allow" }

    let record = loadSessionRecord(conversationId)
    if (!record || typeof record.seq !== "number") {
      // First sight of this conversation without a SessionStart record.
      // Never backfill steps that predate plugin installation.
      let cursor = -1
      for (const entry of entries) {
        if (typeof entry._time === "number" && entry._time < installedAtMs && entry._seq > cursor) {
          cursor = entry._seq
        }
      }
      record = {
        seq: cursor,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        writes: 0,
        cwd,
      }
      if (cursor >= 0) record.skippedBackfill = true
      saveSessionRecord(conversationId, record)
    }

    record.cwd = cwd

    // Opt-in whitelist and requireGitRepo gate BEFORE any bank resolution or HTTP call.
    if (!isOptedIn(baseConfig, cwd) || !meetsGitRepoRequirement(baseConfig, cwd)) {
      let maxSeq = record.seq
      for (const entry of entries) {
        if (entry._seq > maxSeq) maxSeq = entry._seq
      }
      record.seq = maxSeq
      delete record.pending
      record.updatedAt = new Date().toISOString()
      saveSessionRecord(conversationId, record)
      return { decision: "allow" }
    }

    const derivedBank = bankFor(cwd, baseConfig, HARNESS, (msg) => logWarn(msg, baseConfig))
    if (!derivedBank) return { decision: "allow" }

    const { cfg: effectiveConfig, bankId: bank } = applyBankAndPathOverrides(baseConfig, derivedBank, cwd)
    if (!canWriteToServer(effectiveConfig)) return { decision: "allow" }

    record.bank = bank

    // Replay own pending batch with identical operation_id before slicing anything new.
    if (record.pending) {
      const replayed = await postRetain(effectiveConfig, bank, record.pending, logError)
      if (!replayed) {
        saveSessionRecord(conversationId, record)
        return { decision: "allow" }
      }
      record.seq = record.pending.toSeq
      record.updatedAt = new Date().toISOString()
      record.writes = (record.writes ?? 0) + 1
      delete record.pending
      saveSessionRecord(conversationId, record)
    }

    const digest = extractAntigravityDigest(entries, { afterSeq: record.seq })
    if (digest.lastSeq === null) return { decision: "allow" }

    // User-less batch (e.g. tool-only continuation or non-USER_EXPLICIT subagent):
    // costs no HTTP request; still advance cursor.
    if (!digest.segments.some((segment) => segment.role === "user")) {
      record.seq = digest.lastSeq
      record.updatedAt = new Date().toISOString()
      saveSessionRecord(conversationId, record)
      return { decision: "allow" }
    }

    const branch = branchFor(cwd)
    const payload = buildPayload(effectiveConfig, bank, conversationId, digest, {
      fromSeq: digest.firstSeq,
      toSeq: digest.lastSeq,
      lastTime: digest.lastTime,
      harness: HARNESS,
      branch,
    })

    const written = await postRetain(effectiveConfig, bank, payload, logError)
    record.updatedAt = new Date().toISOString()
    if (!written) {
      record.pending = payload
      saveSessionRecord(conversationId, record)
      return { decision: "allow" }
    }

    record.seq = payload.toSeq
    record.writes = (record.writes ?? 0) + 1
    record.documentId = payload.item.document_id
    saveSessionRecord(conversationId, record)

    await replayOrphans(conversationId)
  } catch (error) {
    logError("Stop", error, baseConfig)
  }
  return { decision: "allow" }
}

export function readStdinJson() {
  try {
    const raw = readFileSync(0, "utf8").replace(/^(?:\uFEFF|ï»¿)+/, "").trim()
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
