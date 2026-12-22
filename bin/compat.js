#!/usr/bin/env node
/**
 * Read-only dual-host compatibility report (DSH + Antigravity + official
 * @vectorize-io/hindsight-coding-agents).
 *
 *   node bin/compat.js [--cwd <dir>] [--upstream <package dir>] [--dsh <checkout>] [--json]
 *
 * Exit code 0 means no FAIL; 1 means at least one FAIL. Reads installed files
 * only — nothing is written and nothing is sent.
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { bankFor as dshBankFor, resolveConfig as resolveDshConfig, upstreamConfig as dshUpstreamConfig } from "../index.js"
import { HARNESS as AGY_HARNESS, resolveConfig as resolveAgyConfig, upstreamConfig as agyUpstreamConfig } from "../src/antigravity-runtime.js"
import { bankFor as sharedBankFor } from "../src/hindsight-client.js"
import { isOptedIn, meetsGitRepoRequirement } from "../src/official-gate.js"

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const OK = "OK"
const WARN = "WARN"
const FAIL = "FAIL"
const SKIP = "SKIP"

const rows = []

function record(area, name, status, detail) {
  rows.push({ area, name, status, detail })
}

function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function readJson(file) {
  const text = readText(file)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function parseArgs(argv) {
  const options = { cwd: process.cwd(), json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--json") options.json = true
    else if (arg === "--cwd") options.cwd = path.resolve(argv[index + 1] || "")
    else if (arg === "--upstream") options.upstream = path.resolve(argv[index + 1] || "")
    else if (arg === "--dsh") options.dsh = path.resolve(argv[index + 1] || "")
    else throw new Error(`unknown argument: ${arg}`)
    if (arg !== "--json") index += 1
  }
  return options
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

function dshCheckout(explicit) {
  if (explicit) return explicit
  if (process.env.DSH_REPO) return process.env.DSH_REPO
  const install = process.env.DSH_INSTALL_DIR
  if (!install) return undefined
  const root = path.dirname(path.dirname(install))
  return existsSync(path.join(root, "packages")) ? root : undefined
}

function dshVersion() {
  try {
    return execFileSync("dsh", ["--version"], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return undefined
  }
}

function findUpstream(explicit) {
  if (explicit) return explicit
  const candidates = [
    path.join(os.homedir(), ".hindsight", "coding-agents"),
    path.join(os.homedir(), ".hindsight", "coding-agents-runtime"),
    path.join(os.homedir(), ".cache", "hindsight-coding-agents"),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "package.json"))) return dir
  }
  const profiles = path.join(dshHome(), "profiles")
  try {
    for (const entry of readdirSync(profiles)) {
      const dir = path.join(profiles, entry, "node_modules", "@vectorize-io", "hindsight-coding-agents")
      if (existsSync(path.join(dir, "package.json"))) return dir
    }
  } catch {
    /* ignore */
  }
  return undefined
}

function resolveUpstreamIndependently(harness) {
  const configPath = process.env.HINDSIGHT_CONFIG || path.join(os.homedir(), ".hindsight", "coding-agent.json")
  const file = readJson(configPath) || {}
  const booleans = new Set(["dynamicBankId", "resolveWorktrees", "optInOnly", "requireGitRepo", "disabled", "retainSessions"])
  const lists = new Set(["optInPaths"])
  const envKeys = {
    HINDSIGHT_API_URL: "apiUrl",
    HINDSIGHT_API_TOKEN: "apiToken",
    HINDSIGHT_BANK_ID: "bankId",
    HINDSIGHT_BANK_ID_TEMPLATE: "bankIdTemplate",
    HINDSIGHT_DYNAMIC_BANK_ID: "dynamicBankId",
    HINDSIGHT_RESOLVE_WORKTREES: "resolveWorktrees",
    HINDSIGHT_OPT_IN_ONLY: "optInOnly",
    HINDSIGHT_OPT_IN_PATHS: "optInPaths",
    HINDSIGHT_REQUIRE_GIT_REPO: "requireGitRepo",
    HINDSIGHT_DISABLED: "disabled",
    HINDSIGHT_RETAIN_SESSIONS: "retainSessions",
  }
  const env = {}
  for (const [name, key] of Object.entries(envKeys)) {
    const value = process.env[name]
    if (value === undefined || value.trim() === "") continue
    if (booleans.has(key)) {
      env[key] = ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
    } else if (lists.has(key)) {
      const items = value.split(",").map((entry) => entry.trim()).filter(Boolean)
      if (items.length) env[key] = items
    } else {
      env[key] = value
    }
  }
  const perHarness = file.harnesses && typeof file.harnesses === "object" ? file.harnesses[harness] : undefined
  return { ...env, ...file, ...(perHarness && typeof perHarness === "object" ? perHarness : {}) }
}

function gitProjectRoot(directory) {
  const options = { cwd: directory, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], options).trim()
    if (common && path.basename(common) === ".git") return path.dirname(common)
  } catch {
    /* not a repo */
  }
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], options).trim()
    if (top) return top
  } catch {
    /* not a repo */
  }
  return undefined
}

function gitProjectName(directory) {
  return path.basename(gitProjectRoot(directory) || directory) || "unknown"
}

function upstreamConfiguredDir(dir) {
  const expanded = dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir
  return path.normalize(expanded).replace(new RegExp(`\\${path.sep}+$`), "")
}

function upstreamMappedBank(cfg, directory) {
  const map = cfg.mapPathToBank
  if (!map || typeof map !== "object") return undefined
  const directories = [path.normalize(directory)]
  if (cfg.resolveWorktrees ?? true) {
    const root = gitProjectRoot(directory)
    const normalizedRoot = root ? path.normalize(root) : ""
    if (normalizedRoot && normalizedRoot !== directories[0]) directories.push(normalizedRoot)
  }
  for (const cwd of directories) {
    let best
    for (const [dir, value] of Object.entries(map)) {
      if (typeof dir !== "string") continue
      const prefix = upstreamConfiguredDir(dir)
      if (cwd === prefix || cwd.startsWith(prefix + path.sep)) {
        if (!best || prefix.length > best.len) best = { len: prefix.length, value }
      }
    }
    if (best) return best.value
  }
  return undefined
}

function upstreamBankFor(cwd, cfg, harness) {
  const directory = path.resolve(cwd)
  const mapped = upstreamMappedBank(cfg, directory)
  if (mapped) return mapped
  const dynamic = cfg.dynamicBankId !== undefined ? cfg.dynamicBankId : !cfg.bankId
  if (!dynamic) return cfg.bankId || "coding"
  const template = cfg.bankIdTemplate || "coding-agent::{gitProject}"
  const values = {
    harness,
    project: path.basename(directory) || "unknown",
    gitProject: cfg.resolveWorktrees === false ? path.basename(directory) || "unknown" : gitProjectName(directory),
    channel: process.env.HINDSIGHT_CHANNEL_ID || "default",
    user: process.env.HINDSIGHT_USER_ID || "anonymous",
  }
  return String(template).replace(/\{([a-zA-Z_]+)\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : "unknown"
  )
}

function semver(range, version, root) {
  if (!root) return undefined
  const modulePath = path.join(root, "node_modules", "semver")
  if (!existsSync(modulePath)) return undefined
  try {
    const mod = createRequire(import.meta.url)(modulePath)
    return mod.satisfies(version, range, { includePrerelease: true })
  } catch {
    return undefined
  }
}

const options = parseArgs(process.argv.slice(2))
const checkout = dshCheckout(options.dsh)
const upstreamDir = findUpstream(options.upstream)
const running = dshVersion()
const upstreamPackage = upstreamDir ? readJson(path.join(upstreamDir, "package.json")) : undefined
const upstreamDshDist = upstreamDir ? readText(path.join(upstreamDir, "dist", "dsh.js")) : undefined
const upstreamAgyStopDist = upstreamDir ? readText(path.join(upstreamDir, "dist", "antigravity-stop-hook.js")) : undefined

const dshConfig = resolveDshConfig()
const agyConfig = resolveAgyConfig()
const dshOurs = dshUpstreamConfig()
const agyOurs = agyUpstreamConfig()
const dshTheirs = resolveUpstreamIndependently("dsh")
const agyTheirs = resolveUpstreamIndependently(AGY_HARNESS)

// ---- versions -------------------------------------------------------------
record("version", "DSH", running ? OK : SKIP, running || "dsh --version unavailable")
record(
  "version",
  "official hindsight plugin",
  upstreamPackage?.version ? OK : WARN,
  upstreamPackage ? `${upstreamPackage.version}  ${upstreamDir}` : "not located"
)

// ---- upstream dist probes (DSH + Antigravity) -----------------------------
const dshUpstreamProbes = [
  ["[dsh] write-back still honours retainSessions", ["!cfg.retainSessions"]],
  ["[dsh] retainSessions still defaults to on", ["retainSessions: raw.retainSessions ?? true"]],
  ["[dsh] session document id is conversation:<id>", ["conversation:"]],
  ["[dsh] opt-in gate reads optInPaths and mapPathToBank", ["function isOptedIn(", "optInPaths", "mapPathToBank"]],
  ["[dsh] default bank template is coding-agent::{gitProject}", ['DEFAULT_BANK_NAME = "coding"', 'DEFAULT_TEMPLATE = "coding-agent::{gitProject}"']],
]
for (const [name, needles] of dshUpstreamProbes) {
  if (upstreamDshDist === undefined) {
    record("upstream", name, SKIP, "dist/dsh.js not readable")
    continue
  }
  const missing = needles.filter((needle) => !upstreamDshDist.includes(needle))
  record("upstream", name, missing.length === 0 ? OK : FAIL, missing.length === 0 ? "marker present" : `missing: ${missing.join(", ")}`)
}

const agyUpstreamProbes = [
  ["[agy] stop hook honours retainSessions", ["if (!cfg.retainSessions)"]],
  ["[agy] session document id is conversation:<id>", ["const documentId = `conversation:${sessionId}`"]],
  ["[agy] cwd comes from workspacePaths[0]", ["Array.isArray(ev.workspacePaths) ? ev.workspacePaths[0]"]],
  ["[agy] harness name is antigravity-cli", ['harness: "antigravity-cli"']],
  ["[agy] opt-in gate reads optInPaths and mapPathToBank", ["function isOptedIn(", "optInPaths", "mapPathToBank"]],
]
for (const [name, needles] of agyUpstreamProbes) {
  if (upstreamAgyStopDist === undefined) {
    record("upstream", name, SKIP, "dist/antigravity-stop-hook.js not readable")
    continue
  }
  const missing = needles.filter((needle) => !upstreamAgyStopDist.includes(needle))
  record("upstream", name, missing.length === 0 ? OK : FAIL, missing.length === 0 ? "marker present" : `missing: ${missing.join(", ")}`)
}

// ---- configuration parity (both harnesses) --------------------------------
const parityKeys = [
  "apiUrl",
  "apiToken",
  "bankId",
  "bankIdTemplate",
  "dynamicBankId",
  "resolveWorktrees",
  "optInOnly",
  "optInPaths",
  "requireGitRepo",
  "mapPathToBank",
  "disabled",
  "retainSessions",
]
for (const [label, ours, theirs, cfg] of [
  ["dsh", dshOurs, dshTheirs, dshConfig],
  [AGY_HARNESS, agyOurs, agyTheirs, agyConfig],
]) {
  const drift = parityKeys.filter((key) => JSON.stringify(ours[key]) !== JSON.stringify(theirs[key]))
  record("config", `[${label}] reader agrees with upstream`, drift.length === 0 ? OK : FAIL, drift.length === 0 ? "same keys, same values" : `differs on: ${drift.join(", ")}`)
  record(
    "config",
    `[${label}] official session write-back is off`,
    cfg.retainSessions ? FAIL : OK,
    cfg.retainSessions
      ? "retainSessions resolves true — duplicate writes to conversation:<id>"
      : "retainSessions resolves false"
  )
}

record("config", "server", agyConfig.apiUrl ? OK : WARN, `${agyConfig.apiUrl || "not configured"}${agyConfig.apiToken ? "" : "  (no apiToken)"}`)
record(
  "config",
  "whitelist status for cwd",
  OK,
  `optInOnly=${agyConfig.optInOnly} optedIn=${isOptedIn(agyConfig, options.cwd)} gitReqOk=${meetsGitRepoRequirement(agyConfig, options.cwd)}`
)

// ---- bank agreement -------------------------------------------------------
const ourDshBank = dshBankFor(options.cwd, dshConfig)
const theirDshBank = upstreamBankFor(options.cwd, dshTheirs, "dsh")
const ourAgyBank = sharedBankFor(options.cwd, agyConfig, AGY_HARNESS)
const theirAgyBank = upstreamBankFor(options.cwd, agyTheirs, AGY_HARNESS)

record("config", "[dsh] bank matches upstream", ourDshBank === theirDshBank ? OK : FAIL, ourDshBank === theirDshBank ? ourDshBank : `${ourDshBank} vs ${theirDshBank}`)
record("config", "[agy] bank matches upstream", ourAgyBank === theirAgyBank ? OK : FAIL, ourAgyBank === theirAgyBank ? ourAgyBank : `${ourAgyBank} vs ${theirAgyBank}`)
record(
  "config",
  "DSH and Antigravity share the same bank",
  ourDshBank === ourAgyBank ? OK : WARN,
  ourDshBank === ourAgyBank ? ourAgyBank : `dsh=${ourDshBank} agy=${ourAgyBank}`
)

// ---- Antigravity wiring ---------------------------------------------------
const geminiConfigDir = path.join(os.homedir(), ".gemini", "config")
const globalHooks = readJson(path.join(geminiConfigDir, "hooks.json"))
const globalMcp = readJson(path.join(geminiConfigDir, "mcp_config.json"))
const installedPluginDir = path.join(geminiConfigDir, "plugins", "agent-hindsight-digest")
const installedPluginJson = readJson(path.join(installedPluginDir, "plugin.json"))
const installedPluginHooks = readJson(path.join(installedPluginDir, "hooks.json"))

const hasOfficialPreInvocation = Boolean(
  globalHooks &&
    typeof globalHooks === "object" &&
    Object.values(globalHooks).some(
      (block) =>
        Array.isArray(block?.PreInvocation) &&
        block.PreInvocation.some((h) => String(h?.command ?? "").includes("antigravity-hook.js"))
    )
)
record(
  "agy",
  "official PreInvocation reader hook installed",
  hasOfficialPreInvocation ? OK : WARN,
  hasOfficialPreInvocation ? path.join(geminiConfigDir, "hooks.json") : "missing in ~/.gemini/config/hooks.json (run official install antigravity-cli)"
)

const hasOfficialMcp = Boolean(
  globalMcp?.mcpServers &&
    Object.values(globalMcp.mcpServers).some((s) => Array.isArray(s?.args) && String(s.args[0] ?? "").includes("mcp-server.js"))
)
record(
  "agy",
  "official Hindsight MCP server configured",
  hasOfficialMcp ? OK : WARN,
  hasOfficialMcp ? path.join(geminiConfigDir, "mcp_config.json") : "missing in ~/.gemini/config/mcp_config.json"
)

const hasCustomPlugin = Boolean(
  installedPluginJson?.name === "agent-hindsight-digest" &&
    Array.isArray(installedPluginHooks?.["agent-hindsight-digest"]?.Stop)
)
record(
  "agy",
  "agent-hindsight-digest plugin installed",
  hasCustomPlugin ? OK : WARN,
  hasCustomPlugin ? installedPluginDir : `not found at ${installedPluginDir}`
)

// ---- DSH source probes (optional checkout) --------------------------------
const dshProbes = [
  ["agent/turn-stopping is declared", "packages/core/agent/src/runtime-types.ts", ["agent/turn-stopping"], FAIL],
  ["agent/disposed is declared", "packages/core/agent/src/runtime-types.ts", ["agent/disposed"], FAIL],
  ["Session.readEvents() exists", "packages/core/session/src/session.ts", ["readEvents("], FAIL],
  ["turn/end is still a session event", "packages/core/session/src/known-event-types.ts", ["'turn/end',"], FAIL],
]
for (const [name, relative, needles, missingStatus] of dshProbes) {
  if (!checkout) {
    record("dsh", name, SKIP, "checkout not found (pass --dsh)")
    continue
  }
  const source = readText(path.join(checkout, relative))
  if (source === undefined) {
    record("dsh", name, SKIP, `${relative} not readable`)
    continue
  }
  const missing = needles.filter((needle) => !source.includes(needle))
  record("dsh", name, missing.length === 0 ? OK : missingStatus, missing.length === 0 ? "marker present" : `missing: ${missing.join(", ")}`)
}

const own = readJson(path.join(ROOT, "package.json"))
const declared = own?.engines?.dsh
if (declared && running) {
  const satisfied = semver(declared, running, checkout)
  record(
    "declared",
    "engines.dsh",
    satisfied === undefined ? SKIP : satisfied ? OK : FAIL,
    `${declared} vs ${running}${satisfied === undefined ? "  (semver not locatable)" : ""}`
  )
} else if (declared) {
  record("declared", "engines.dsh", SKIP, `${declared} (running version unknown)`)
}

// ---- report ---------------------------------------------------------------
const failed = rows.filter((row) => row.status === FAIL)
const warned = rows.filter((row) => row.status === WARN)

if (options.json) {
  console.log(
    JSON.stringify(
      {
        dsh: running || null,
        upstream: upstreamPackage?.version || null,
        cwd: options.cwd,
        dshBank: ourDshBank,
        agyBank: ourAgyBank,
        rows,
      },
      null,
      2
    )
  )
} else {
  console.log("agent-hindsight-digest dual-host compatibility report")
  console.log(`DSH              ${running || "unknown"}`)
  console.log(`upstream plugin  ${upstreamPackage ? upstreamPackage.version : "not located"}${upstreamDir ? `   ${upstreamDir}` : ""}`)
  console.log(`cwd              ${options.cwd}`)
  console.log(`bank (dsh/agy)   ${ourDshBank} / ${ourAgyBank}`)
  console.log("")
  const width = Math.max(...rows.map((row) => row.name.length))
  for (const row of rows) {
    console.log(`${row.status.padEnd(4)}  ${row.area.padEnd(8)}  ${row.name.padEnd(width)}  ${row.detail}`)
  }
  console.log("")
  console.log(`${rows.length} checks: ${rows.length - failed.length - warned.length} ok, ${warned.length} warn, ${failed.length} fail`)
}

process.exitCode = failed.length > 0 ? 1 : 0
