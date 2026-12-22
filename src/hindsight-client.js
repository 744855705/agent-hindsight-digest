/**
 * Shared Hindsight HTTP writer, bank & branch resolvers, and idempotent payload
 * construction used by both the DSH plugin and Antigravity hooks.
 */

import { execFileSync, execSync } from "node:child_process"
import { createHash } from "node:crypto"
import path from "node:path"

import { BankResolutionError, deriveBankId, isCloudUrl } from "./official-gate.js"

const REQUEST_TIMEOUT_MS = 5000
const BRANCH_TTL_MS = 30_000
const branchCache = new Map()

export function redact(text, config) {
  let out = String(text ?? "")
  const token = config?.apiToken
  if (token && token.length >= 8) out = out.split(token).join("<redacted>")
  return out
}

export function canWriteToServer(config) {
  if (!config || config.disabled || !config.apiUrl) return false
  if (isCloudUrl(config.apiUrl) && !config.apiToken) return false
  return true
}

export function bankFor(cwd, config, harness, onWarn) {
  try {
    return deriveBankId(config, cwd || process.cwd(), harness)
  } catch (error) {
    if (error instanceof BankResolutionError) {
      onWarn?.(`bank unresolved: skipping (${error.message})`)
      return undefined
    }
    throw error
  }
}

/**
 * `branch:<name>` for the retain item. Thirty-second cache: a burst of turns
 * costs one `git` fork, yet a checkout made mid-session is picked up. A detached
 * HEAD is `detached`, and a directory outside git gets no tag at all.
 */
export function branchFor(cwd) {
  const directory = path.resolve(cwd || process.cwd())
  const cached = branchCache.get(directory)
  if (cached && Date.now() - cached.at < BRANCH_TTL_MS) return cached.value
  const options = { cwd: directory, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }
  let value
  try {
    value = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], options).trim() || undefined
  } catch {
    /* detached HEAD or non-git directory */
  }
  if (value === undefined) {
    try {
      value = execFileSync("git", ["rev-parse", "--short", "HEAD"], options).trim() ? "detached" : undefined
    } catch {
      value = undefined
    }
  }
  branchCache.set(directory, { value, at: Date.now() })
  return value
}

/** Deterministic UUIDv5-shaped id derived from sha1, so a retry dedupes server-side. */
export function operationId(...parts) {
  const digest = createHash("sha1").update(parts.join("|")).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function bankUrl(config, bank, suffix = "") {
  return `${config.apiUrl}/v1/default/banks/${encodeURIComponent(bank)}${suffix}`
}

function buildHeaders(config) {
  const headers = {
    "content-type": "application/json",
    ...(config.apiHeaders ?? {}),
  }
  if (config.apiHeadersCommand) {
    for (const [name, command] of Object.entries(config.apiHeadersCommand)) {
      try {
        const value = execSync(command, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim()
        if (value) headers[name] = value
      } catch {
        /* best effort, matching upstream */
      }
    }
  }
  if (config.apiToken) headers.authorization = `Bearer ${config.apiToken}`
  return headers
}

async function sendJson(config, method, url, body) {
  return fetch(url, {
    method,
    headers: buildHeaders(config),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
}

export function buildPayload(config, bank, sessionId, digest, { fromSeq, toSeq, lastTime, harness, branch }) {
  const baseTags = ["source:conversation", `harness:${harness}`]
  return {
    fromSeq,
    toSeq,
    operationId: operationId(config.apiUrl, bank, sessionId, fromSeq, toSeq),
    item: {
      content: digest.markdown,
      document_id: `conversation:${sessionId}`,
      update_mode: "append",
      timestamp: new Date(Number.isFinite(lastTime) ? lastTime : Date.now()).toISOString(),
      tags: branch ? [...baseTags, `branch:${branch}`] : baseTags,
    },
  }
}

/**
 * POST one append. A 404 means the bank does not exist yet: create it with an
 * empty PUT and retry exactly once.
 */
export async function postRetain(config, bank, payload, onError) {
  const body = {
    items: [payload.item],
    async: true,
    operation_id: payload.operationId,
  }
  let response
  try {
    response = await sendJson(config, "POST", bankUrl(config, bank, "/memories"), body)
    if (response.status === 404) {
      await sendJson(config, "PUT", bankUrl(config, bank), {})
      response = await sendJson(config, "POST", bankUrl(config, bank, "/memories"), body)
    }
  } catch (error) {
    onError?.("retain request", error, config)
    return false
  }
  if (!response.ok) {
    let detail = ""
    try {
      detail = (await response.text()).slice(0, 200)
    } catch {
      /* ignore */
    }
    onError?.("retain rejected", new Error(`HTTP ${response.status} ${detail}`), config)
    return false
  }
  return true
}
