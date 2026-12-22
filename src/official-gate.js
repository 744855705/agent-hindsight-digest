/**
 * Upstream-compatible opt-in gate, git-layout probe, bank derivation, and
 * config layering.
 *
 * Synced with @vectorize-io/hindsight-coding-agents@0.10.1
 * (src/core/git-layout.ts, src/core/git-remote.ts, src/core/bank.ts,
 * src/core/config.ts) so the whitelist decision, bank naming, and config
 * precedence are identical across DSH, Antigravity, and the official plugin.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path"

// ---------------------------------------------------------------------------
// src/core/git-layout.ts
// ---------------------------------------------------------------------------

const TRANSIENT = new Set(["EAGAIN", "EMFILE", "ENFILE", "EBUSY", "EINTR", "EIO", "ETIMEDOUT"])
const ATTEMPTS = 3
const BACKOFF_MS = 20

function errorCode(error) {
  return error?.code ?? ""
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

class TransientProbeError extends Error {}

function entryKind(targetPath) {
  try {
    const st = lstatSync(targetPath)
    return st.isDirectory() ? "dir" : "file"
  } catch (error) {
    if (TRANSIENT.has(errorCode(error))) throw new TransientProbeError(errorCode(error))
    return "none"
  }
}

function readTextOrNull(targetPath) {
  try {
    return readFileSync(targetPath, "utf8")
  } catch (error) {
    if (TRANSIENT.has(errorCode(error))) throw new TransientProbeError(errorCode(error))
    return null
  }
}

function gitDirFromPointer(text, holder) {
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text)
  if (!match) return null
  const target = match[1]
  return isAbsolute(target) ? target : resolve(holder, target)
}

function commonDirOf(gitDir) {
  const pointer =
    entryKind(join(gitDir, "commondir")) === "file"
      ? readTextOrNull(join(gitDir, "commondir"))?.trim()
      : null
  if (!pointer) return gitDir
  return isAbsolute(pointer) ? pointer : resolve(gitDir, pointer)
}

function isBare(commonDir) {
  const config = readTextOrNull(join(commonDir, "config"))
  return config !== null && /^\s*bare\s*=\s*true\s*$/im.test(config)
}

function looksLikeBareRepository(directory) {
  return (
    entryKind(join(directory, "HEAD")) === "file" &&
    entryKind(join(directory, "objects")) === "dir" &&
    entryKind(join(directory, "refs")) === "dir"
  )
}

function canonical(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

function resolvedLayout(commonDir) {
  if (entryKind(commonDir) !== "dir") return null
  const canonicalDir = canonical(commonDir)
  return { status: "resolved", commonDir: canonicalDir, bare: isBare(canonicalDir) }
}

function probeOnce(directory) {
  let current = resolve(directory)
  for (;;) {
    const dotGit = join(current, ".git")
    const kind = entryKind(dotGit)
    if (kind === "dir") {
      const layout = resolvedLayout(commonDirOf(dotGit))
      if (layout) return layout
    } else if (kind === "file") {
      const text = readTextOrNull(dotGit)
      const gitDir = text ? gitDirFromPointer(text, current) : null
      const layout = gitDir ? resolvedLayout(commonDirOf(gitDir)) : null
      if (layout) return layout
    }
    if (looksLikeBareRepository(current)) {
      const layout = resolvedLayout(current)
      if (layout) return layout
    }
    const parent = dirname(current)
    if (parent === current) return { status: "absent" }
    current = parent
  }
}

function probeGitLayout(directory) {
  if (!directory) return { status: "absent" }
  let last = ""
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (attempt) sleepSync(BACKOFF_MS * attempt)
    try {
      return probeOnce(directory)
    } catch (error) {
      last = error instanceof TransientProbeError ? error.message : errorCode(error) || "unknown"
    }
  }
  return { status: "failed", reason: last }
}

// ---------------------------------------------------------------------------
// src/core/git-remote.ts
// ---------------------------------------------------------------------------

function parseRemoteUrl(raw) {
  const trimmed = raw.trim().replace(/[?#].*$/, "")
  if (/^file:/i.test(trimmed) || /^[a-z]:[\\/]/i.test(trimmed)) return null
  let url
  let remotePath
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    url = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
    remotePath = parsed.pathname
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(trimmed)
    if (!scp) return null
    url = `${scp[1]}:${scp[2]}`
    remotePath = scp[2]
  }
  const parts = remotePath.replace(/\.git\/?$/, "").split("/").filter(Boolean)
  if (parts.length < 2) return null
  return { owner: parts.slice(0, -1).join("/"), fullName: parts.join("/"), url }
}

function gitOrigin(commonDir) {
  let config
  try {
    config = readFileSync(join(commonDir, "config"), "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
  let inOrigin = false
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]/.exec(line)
    if (section) {
      inOrigin = /^[Rr][Ee][Mm][Oo][Tt][Ee]\s+"origin"$/.test(section[1].trim())
      continue
    }
    const url = inOrigin && /^\s*url\s*=\s*(.*)$/i.exec(line)
    if (url) {
      const quoted = /^"(.*)"/.exec(url[1])
      return parseRemoteUrl(quoted ? quoted[1] : url[1].replace(/\s[#;].*$/, ""))
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// src/core/template.ts
// ---------------------------------------------------------------------------

const PLACEHOLDER = /\{([a-zA-Z_]+)\}/g

function applyTemplate(template, resolvers, what) {
  return template.replace(PLACEHOLDER, (_, name) => {
    const resolveValue = resolvers[name]
    if (!resolveValue) {
      console.error(
        `hindsight: unknown ${what} placeholder "{${name}}" — valid: ` +
          Object.keys(resolvers).sort().map((k) => `{${k}}`).join(", ")
      )
      return "unknown"
    }
    return resolveValue()
  })
}

// ---------------------------------------------------------------------------
// src/core/bank.ts
// ---------------------------------------------------------------------------

export const DEFAULT_BANK_NAME = "coding"
export const DEFAULT_TEMPLATE = "coding-agent::{gitProject}"
export const CLOUD_URL = "https://api.hindsight.ai"
const LEGACY_CLOUD_URL = "https://api.hindsight.vectorize.io"
const DEFAULT_DAEMON_PORT = 9077

export class BankResolutionError extends Error {
  constructor(message) {
    super(message)
    this.name = "BankResolutionError"
  }
}

function resolveProjectRoot(directory) {
  if (!directory) return { status: "absent" }
  const layout = probeGitLayout(directory)
  if (layout.status !== "resolved") return layout
  const commonDir = layout.commonDir
  if (basename(commonDir) === ".git") {
    return { status: "resolved", root: dirname(commonDir), commonDir }
  }
  if (basename(commonDir).startsWith(".") && layout.bare) {
    return { status: "resolved", root: dirname(commonDir), commonDir }
  }
  return { status: "resolved", root: commonDir, commonDir }
}

const PROJECT_ROOT_ENV = ["CLAUDE_PROJECT_DIR"]

function nearestExistingDir(directory) {
  let current = directory
  while (current) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return ""
    current = parent
  }
  return ""
}

function nfc(text) {
  return text.normalize("NFC")
}

function dirName(directory) {
  return (directory && nfc(basename(directory))) || "unknown"
}

function mainWorktreeRoot(directory, sessionRoot = "") {
  const candidates = [
    nearestExistingDir(directory),
    sessionRoot,
    ...PROJECT_ROOT_ENV.map((v) => process.env[v] || ""),
  ]
  let failure = null
  for (const candidate of candidates) {
    if (!candidate) continue
    const projectRoot = resolveProjectRoot(candidate)
    if (projectRoot.status === "resolved") return projectRoot
    if (projectRoot.status === "failed") failure = projectRoot
  }
  return failure ?? { status: "absent" }
}

function projectOrigin(directory, sessionRoot = "") {
  const projectRoot = mainWorktreeRoot(directory, sessionRoot)
  if (projectRoot.status === "failed") {
    throw new BankResolutionError(
      `git probe failed for ${directory} (${projectRoot.reason}) — refusing to guess its origin`
    )
  }
  if (projectRoot.status === "absent") return null
  try {
    return gitOrigin(projectRoot.commonDir)
  } catch (error) {
    throw new BankResolutionError(`could not read the origin of ${projectRoot.root}: ${error}`)
  }
}

function originResolvers(lookup, encode = (v) => v) {
  let origin
  const field = (key) => () => {
    if (origin === undefined) origin = lookup()
    return origin ? encode(origin[key]) : "unknown"
  }
  return { gitOwner: field("owner"), gitRepoFullName: field("fullName"), repoUrl: field("url") }
}

function gitProjectName(directory, resolveWorktrees, sessionRoot = "") {
  if (resolveWorktrees) {
    const projectRoot = mainWorktreeRoot(directory, sessionRoot)
    if (projectRoot.status === "resolved") return nfc(basename(projectRoot.root))
    if (projectRoot.status === "failed") {
      throw new BankResolutionError(
        `git probe failed for ${directory} (${projectRoot.reason}) — refusing to guess a bank id`
      )
    }
  }
  return dirName(sessionRoot || directory)
}

function configuredDir(dir) {
  const expanded = dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(1)) : dir
  return normalize(expanded).replace(new RegExp(`\\${sep}+$`), "")
}

function configuredDirCandidates(dir) {
  const normalized = configuredDir(dir)
  const real = canonical(normalized)
  return real && real !== normalized ? [normalized, normalize(real).replace(new RegExp(`\\${sep}+$`), "")] : [normalized]
}

function isWithin(directory, configured, platform = process.platform) {
  let lhs = nfc(directory)
  let rhs = nfc(configured)
  if (platform === "win32") {
    lhs = lhs.toLowerCase()
    rhs = rhs.toLowerCase()
  }
  return lhs === rhs || lhs.startsWith(rhs + sep)
}

function mapLookup(map, directory) {
  const cwd = normalize(directory)
  let best
  for (const [dir, value] of Object.entries(map)) {
    for (const prefix of configuredDirCandidates(dir)) {
      if (isWithin(cwd, prefix)) {
        if (!best || prefix.length > best.len) best = { len: prefix.length, value }
      }
    }
  }
  return best?.value
}

function lookupDirectories(config, directory, sessionRoot = "") {
  const directories = [normalize(directory)]
  const realDir = canonical(directories[0])
  if (realDir && normalize(realDir) !== directories[0]) directories.push(normalize(realDir))
  if (config.resolveWorktrees ?? true) {
    const projectRoot = mainWorktreeRoot(directory, sessionRoot)
    const normalizedRoot = projectRoot.status === "resolved" ? normalize(projectRoot.root) : ""
    if (normalizedRoot && !directories.includes(normalizedRoot)) directories.push(normalizedRoot)
  }
  return directories
}

export function isOptedIn(config, directory) {
  if (!config.optInOnly) return true
  if (!directory) return false
  const directories = lookupDirectories(config, directory)
  if (
    directories.some((candidate) =>
      (config.optInPaths ?? []).some(
        (configured) =>
          configured && configuredDirCandidates(configured).some((prefix) => isWithin(candidate, prefix))
      )
    )
  ) {
    return true
  }
  const pathMap = config.mapPathToBank
  return Boolean(pathMap && directories.some((candidate) => mapLookup(pathMap, candidate)))
}

export function meetsGitRepoRequirement(config, directory) {
  if (!config.requireGitRepo) return true
  if (config.mapPathToBank && directory && mapLookup(config.mapPathToBank, directory)) return true
  const projectRoot = mainWorktreeRoot(directory)
  return projectRoot.status !== "absent"
}

export function pathSection(config, paths, directory) {
  if (!directory || !paths) return undefined
  return lookupDirectories(config, directory)
    .map((candidate) => mapLookup(paths, candidate))
    .find((section) => section !== undefined)
}

export function mappedBank(config, directory, sessionRoot) {
  const pathMap = config.mapPathToBank
  if (!directory || !pathMap) return undefined
  return lookupDirectories(config, directory, sessionRoot)
    .map((candidate) => mapLookup(pathMap, candidate))
    .find((bank) => bank !== undefined)
}

export function deriveBankId(config, directory, harness = "coding", sessionRoot) {
  const mapped = mappedBank(config, directory, sessionRoot)
  if (mapped) return mapped
  const dynamic = config.dynamicBankId ?? !config.bankId
  if (!dynamic) return config.bankId || DEFAULT_BANK_NAME
  const resolvers = {
    harness: () => harness,
    project: () => dirName(directory),
    gitProject: () => gitProjectName(directory, config.resolveWorktrees ?? true, sessionRoot),
    ...originResolvers(
      () => projectOrigin(directory, sessionRoot),
      (value) => value.replaceAll("/", ":")
    ),
    channel: () => process.env.HINDSIGHT_CHANNEL_ID || "default",
    user: () => process.env.HINDSIGHT_USER_ID || "anonymous",
  }
  return applyTemplate(config.bankIdTemplate || DEFAULT_TEMPLATE, resolvers, "bankIdTemplate")
}

// ---------------------------------------------------------------------------
// src/core/config.ts
// ---------------------------------------------------------------------------

function resolveApiHeaders(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
      out[k.trim()] = v.trim()
    }
  }
  return Object.keys(out).length ? out : undefined
}

function tokenFromEnv(name) {
  if (typeof name !== "string" || !name) return undefined
  const value = process.env[name]?.trim()
  return value || undefined
}

export function isCloudUrl(url) {
  const normalized = String(url ?? "").trim().replace(/\/+$/, "")
  return normalized === CLOUD_URL || normalized === LEGACY_CLOUD_URL
}

export function resolveOfficialConfig(raw = {}) {
  const serverMode = ["cloud", "self-hosted", "daemon"].includes(raw.serverMode) ? raw.serverMode : "cloud"
  const apiPort = raw.apiPort || DEFAULT_DAEMON_PORT
  const apiUrl = serverMode === "daemon" ? `http://127.0.0.1:${apiPort}` : raw.apiUrl ?? CLOUD_URL
  return {
    serverMode,
    apiUrl: typeof apiUrl === "string" ? apiUrl.trim().replace(/\/+$/, "") : "",
    apiToken: (raw.apiToken || tokenFromEnv(raw.apiTokenEnv) || "").trim() || undefined,
    apiHeaders: resolveApiHeaders(raw.apiHeaders),
    apiHeadersCommand: resolveApiHeaders(raw.apiHeadersCommand),
    apiPort,
    bankId: raw.bankId,
    dynamicBankId: raw.dynamicBankId,
    bankIdTemplate: raw.bankIdTemplate,
    mapPathToBank: raw.mapPathToBank,
    resolveWorktrees: raw.resolveWorktrees,
    optInOnly: raw.optInOnly ?? false,
    optInPaths: Array.isArray(raw.optInPaths)
      ? raw.optInPaths.filter((p) => typeof p === "string" && p.trim() !== "")
      : [],
    requireGitRepo: raw.requireGitRepo ?? false,
    harness: raw.harness,
    disabled: raw.disabled ?? false,
    retainSessions: raw.retainSessions ?? true,
    banks: raw.banks && typeof raw.banks === "object" ? raw.banks : {},
    paths: raw.paths && typeof raw.paths === "object" ? raw.paths : {},
  }
}

const BANK_OVERRIDE_EXCLUDED = new Set([
  "bankId",
  "bankIdTemplate",
  "mapPathToBank",
  "dynamicBankId",
  "resolveWorktrees",
  "optInOnly",
  "optInPaths",
  "requireGitRepo",
  "harness",
  "keepToolInputs",
  "retainActions",
  "banks",
  "paths",
])

function overrideFields(section) {
  if (!section || typeof section !== "object") return {}
  const safe = { ...section }
  for (const key of BANK_OVERRIDE_EXCLUDED) delete safe[key]
  return safe
}

function resolvePartial(cfg, patch) {
  const full = resolveOfficialConfig({ ...patch, harness: patch.harness ?? cfg.harness })
  const out = {}
  for (const key of Object.keys(patch)) {
    if (key in full) out[key] = full[key]
  }
  if (!("apiToken" in patch) && full.apiToken) out.apiToken = full.apiToken
  if ("serverMode" in patch || "apiUrl" in patch || "apiPort" in patch) {
    const conn = resolveOfficialConfig({
      serverMode: patch.serverMode ?? cfg.serverMode,
      apiPort: patch.apiPort ?? cfg.apiPort,
      apiUrl: "apiUrl" in patch ? patch.apiUrl : patch.serverMode === "daemon" ? undefined : cfg.apiUrl,
    })
    out.serverMode = conn.serverMode
    out.apiPort = conn.apiPort
    out.apiUrl = conn.apiUrl
  }
  return out
}

/**
 * Apply `paths.<prefix>` and `banks.<resolvedId>` overrides identically to
 * official @vectorize-io/hindsight-coding-agents@0.10.1 (`applyBankConfig`).
 */
export function applyBankAndPathOverrides(cfg, resolvedId, directory) {
  if (directory !== undefined && (!isOptedIn(cfg, directory) || !meetsGitRepoRequirement(cfg, directory))) {
    return { cfg: { ...cfg, disabled: true }, bankId: resolvedId }
  }
  let next = cfg
  const byPath = directory === undefined ? undefined : pathSection(next, next.paths, directory)
  if (byPath) {
    const { bank: _rename, ...rest } = overrideFields(byPath)
    next = { ...next, ...resolvePartial(next, rest) }
  }
  const section = next.banks?.[resolvedId]
  let bankId = resolvedId
  if (section) {
    const safe = overrideFields(section)
    if (typeof safe.bank === "string" && safe.bank) bankId = safe.bank
    delete safe.bank
    next = { ...next, ...resolvePartial(next, safe) }
  }
  if (!next.disabled && !next.apiToken && isCloudUrl(next.apiUrl)) {
    return { cfg: { ...next, disabled: true }, bankId }
  }
  return { cfg: next, bankId }
}

function readRaw(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.error(`hindsight: ignoring invalid config at ${filePath}: ${error?.message || error}`)
    }
    return {}
  }
}

function mergeRaw(a, b) {
  const { harnesses: _drop, ...flat } = b
  const fromEnv = b.apiToken ? undefined : tokenFromEnv(b.apiTokenEnv)
  return {
    ...a,
    ...flat,
    ...(fromEnv ? { apiToken: fromEnv } : {}),
    banks: { ...(a.banks ?? {}), ...(b.banks ?? {}) },
    paths: { ...(a.paths ?? {}), ...(b.paths ?? {}) },
  }
}

function applyLayer(raw, layer, harness) {
  let out = mergeRaw(raw, layer)
  const perHarness = harness ? layer.harnesses?.[harness] : undefined
  if (perHarness) out = mergeRaw(out, perHarness)
  return out
}

const ENV_KEYS = {
  serverMode: "HINDSIGHT_SERVER_MODE",
  apiUrl: "HINDSIGHT_API_URL",
  apiToken: "HINDSIGHT_API_TOKEN",
  apiPort: "HINDSIGHT_API_PORT",
  daemonIdleTimeout: "HINDSIGHT_DAEMON_IDLE_TIMEOUT",
  embedVersion: "HINDSIGHT_EMBED_VERSION",
  embedPackagePath: "HINDSIGHT_EMBED_PACKAGE_PATH",
  daemonProfile: "HINDSIGHT_DAEMON_PROFILE",
  bankId: "HINDSIGHT_BANK_ID",
  dynamicBankId: "HINDSIGHT_DYNAMIC_BANK_ID",
  bankIdTemplate: "HINDSIGHT_BANK_ID_TEMPLATE",
  resolveWorktrees: "HINDSIGHT_RESOLVE_WORKTREES",
  optInOnly: "HINDSIGHT_OPT_IN_ONLY",
  optInPaths: "HINDSIGHT_OPT_IN_PATHS",
  requireGitRepo: "HINDSIGHT_REQUIRE_GIT_REPO",
  harness: "HINDSIGHT_HARNESS",
  disabled: "HINDSIGHT_DISABLED",
  retainSessions: "HINDSIGHT_RETAIN_SESSIONS",
  sessionsApi: "HINDSIGHT_SESSIONS_API",
  retainActions: "HINDSIGHT_RETAIN_ACTIONS",
  maxParallelRetains: "HINDSIGHT_MAX_PARALLEL_RETAINS",
  reflectTimeoutMs: "HINDSIGHT_REFLECT_TIMEOUT_MS",
  reflectToolTimeoutMs: "HINDSIGHT_REFLECT_TOOL_TIMEOUT_MS",
  injectTimeoutMs: "HINDSIGHT_INJECT_TIMEOUT_MS",
  injectQueryMaxChars: "HINDSIGHT_INJECT_QUERY_MAX_CHARS",
  reflectBudget: "HINDSIGHT_REFLECT_BUDGET",
  autoInject: "HINDSIGHT_AUTO_INJECT",
  autoInjectEveryTurns: "HINDSIGHT_AUTO_INJECT_EVERY_TURNS",
  showHookNotices: "HINDSIGHT_SHOW_HOOK_NOTICES",
  writeTools: "HINDSIGHT_WRITE_TOOLS",
  reflectIncludeSources: "HINDSIGHT_REFLECT_INCLUDE_SOURCES",
  pageSearchLimit: "HINDSIGHT_PAGE_SEARCH_LIMIT",
  toolGuideExtra: "HINDSIGHT_TOOL_GUIDE_EXTRA",
  sessionContext: "HINDSIGHT_SESSION_CONTEXT",
  toolGuideMoments: "HINDSIGHT_TOOL_GUIDE_MOMENTS",
  pageScope: "HINDSIGHT_PAGE_SCOPE",
  autoReflect: "HINDSIGHT_AUTO_REFLECT",
  pageRefreshEveryTurns: "HINDSIGHT_PAGE_REFRESH_EVERY_TURNS",
  pageTriggerType: "HINDSIGHT_PAGE_TRIGGER_TYPE",
  pageTriggerCron: "HINDSIGHT_PAGE_TRIGGER_CRON",
  autoSeed: "HINDSIGHT_AUTO_SEED",
  seedLimit: "HINDSIGHT_SEED_LIMIT",
  codebaseSurvey: "HINDSIGHT_CODEBASE_SURVEY",
  surveyModel: "HINDSIGHT_SURVEY_MODEL",
  surveyBudgetUsd: "HINDSIGHT_SURVEY_BUDGET_USD",
  surveyRefreshCommits: "HINDSIGHT_SURVEY_REFRESH_COMMITS",
  logLevel: "HINDSIGHT_LOG_LEVEL",
  autoUpdate: "HINDSIGHT_AUTO_UPDATE",
  gitIngest: "HINDSIGHT_GIT_INGEST",
  observationScopes: "HINDSIGHT_OBSERVATION_SCOPES",
  retainTags: "HINDSIGHT_RETAIN_TAGS",
  recallTags: "HINDSIGHT_RECALL_TAGS",
  recallTagsMatch: "HINDSIGHT_RECALL_TAGS_MATCH",
  manageBankConfig: "HINDSIGHT_MANAGE_BANK_CONFIG",
  retainExtractionMode: "HINDSIGHT_RETAIN_EXTRACTION_MODE",
}

const ENV_BOOLEANS = new Set([
  "dynamicBankId",
  "resolveWorktrees",
  "optInOnly",
  "requireGitRepo",
  "disabled",
  "retainSessions",
  "showHookNotices",
  "sessionsApi",
  "retainActions",
  "autoReflect",
  "autoSeed",
  "codebaseSurvey",
  "autoUpdate",
  "manageBankConfig",
  "writeTools",
  "reflectIncludeSources",
])

const ENV_LISTS = new Set(["retainTags", "recallTags", "optInPaths", "sessionContext"])

const ENV_NUMBERS = new Set([
  "apiPort",
  "daemonIdleTimeout",
  "maxParallelRetains",
  "reflectTimeoutMs",
  "reflectToolTimeoutMs",
  "injectTimeoutMs",
  "injectQueryMaxChars",
  "pageSearchLimit",
  "pageRefreshEveryTurns",
  "autoInjectEveryTurns",
  "seedLimit",
  "surveyBudgetUsd",
  "surveyRefreshCommits",
])

function readEnvConfig(env = process.env) {
  const out = {}
  for (const [key, name] of Object.entries(ENV_KEYS)) {
    const value = env[name]
    if (value === undefined || value.trim() === "") continue
    if (ENV_BOOLEANS.has(key)) {
      out[key] = ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
    } else if (ENV_LISTS.has(key)) {
      const items = value.split(",").map((v) => v.trim()).filter(Boolean)
      if (items.length) out[key] = items
    } else if (ENV_NUMBERS.has(key)) {
      const n = Number(value)
      if (Number.isFinite(n)) out[key] = n
      else console.error(`hindsight: ignoring ${name}=${value} — not a number`)
    } else {
      out[key] = value
    }
  }
  return out
}

export function sharedConfigFile() {
  return process.env.HINDSIGHT_CONFIG || join(homedir(), ".hindsight", "coding-agent.json")
}

/** The official plugin's config precedence: env, then file, then `harnesses.<harness>`. */
export function readOfficialConfig(file, harness = "dsh") {
  const filePath = file || sharedConfigFile()
  const withEnv = applyLayer({}, readEnvConfig(), harness)
  const raw = applyLayer(withEnv, readRaw(filePath), harness)
  if (!raw.harness && harness) raw.harness = harness
  return raw
}
