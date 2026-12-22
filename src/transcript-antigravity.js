/**
 * Antigravity transcript parser & decision-layer digest extractor.
 *
 * Reads Antigravity's JSONL conversation transcripts (preferring sibling
 * `transcript_full.jsonl` when present so long user/assistant messages are
 * never truncated by the compact `transcript.jsonl` view) and extracts only
 * the decision layer in the exact same style as DSH:
 *
 *   keep  USER_INPUT with source === "USER_EXPLICIT" (or legacy role === "user")
 *         — unwraps <USER_REQUEST>...</USER_REQUEST>, strips injected memory
 *         tags and standalone "执行" receipt lines (preserving fenced code)
 *   keep  PLANNER_RESPONSE visible prose (`content`, never `thinking` or tools)
 *   keep  ask_question / ask_user_question tool calls paired with their answers
 *         (dropping receipt-only or unanswered exchanges)
 *   drop  everything else (GENERIC tool logs, thinking, system/hook injections)
 */

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import {
  hasBareReceiptLine,
  indentLines,
  isReceiptText,
  keepSegment,
  parseJsonLoose,
  renderAsk,
  renderDigest,
  statsLine,
  stripInjectedMemory,
  stripReceiptLines,
} from "./digest-core.js"

export { hasBareReceiptLine, isReceiptText, renderDigest, statsLine, stripReceiptLines }

const ASK_TOOLS = new Set(["ask_question", "ask_user_question"])

const WRAPPER_TAG_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|ACTIVE_DOCUMENT|OPEN_FILES|WORKSPACE_CONTEXT|SYSTEM_MESSAGE)\b[\s\S]*?<\/\1>/g

/**
 * Prefer sibling `transcript_full.jsonl` next to `transcript.jsonl` because
 * Antigravity truncates long fields in compact `transcript.jsonl` with
 * `truncated_fields: ["content"]`.
 */
export function resolveTranscriptFile(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath) return undefined
  if (path.basename(transcriptPath) === "transcript.jsonl") {
    const full = path.join(path.dirname(transcriptPath), "transcript_full.jsonl")
    if (existsSync(full)) return full
  }
  return transcriptPath
}

export function parseAntigravityJsonl(text) {
  const entries = []
  const lines = String(text ?? "").split("\n")
  let fallbackIndex = 0
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const event = JSON.parse(line)
      if (!event || typeof event !== "object" || Array.isArray(event)) continue
      const seq = typeof event.step_index === "number" ? event.step_index : fallbackIndex
      const rawTime = event.created_at ?? event.timestamp
      const parsedTime = typeof rawTime === "number" ? rawTime : Date.parse(String(rawTime ?? ""))
      entries.push({
        ...event,
        _seq: seq,
        _time: Number.isFinite(parsedTime) ? parsedTime : undefined,
      })
      fallbackIndex += 1
    } catch {
      /* ignore malformed lines */
    }
  }
  return entries
}

export function readAntigravityTranscriptFile(transcriptPath) {
  const resolved = resolveTranscriptFile(transcriptPath)
  if (!resolved || !existsSync(resolved)) return { file: resolved, entries: [] }
  try {
    const text = readFileSync(resolved, "utf8")
    return { file: resolved, entries: parseAntigravityJsonl(text) }
  } catch {
    return { file: resolved, entries: [] }
  }
}

export function unwrapUserContent(raw) {
  const text = String(raw ?? "")
  const matches = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)]
  const body = matches.length
    ? matches.map((m) => m[1].trim()).filter(Boolean).join("\n\n")
    : text.replace(WRAPPER_TAG_RE, "")
  return stripReceiptLines(stripInjectedMemory(body))
}

function stripToolTimestampHeader(text) {
  return String(text ?? "")
    .replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, "")
    .trim()
}

function parseQuestionsArg(args) {
  if (!args || typeof args !== "object") return []
  const raw = args.questions
  if (Array.isArray(raw)) return raw
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed
    } catch {
      const loose = parseJsonLoose(raw)
      if (Array.isArray(loose?.questions)) return loose.questions
    }
  }
  return []
}

function renderAntigravityAsk(questions, resultEntry) {
  if (!Array.isArray(questions) || questions.length === 0 || !resultEntry) return ""
  if (resultEntry.status && resultEntry.status !== "DONE") return ""
  const body = stripToolTimestampHeader(resultEntry.content)
  if (!body) return ""

  // 1. Structured JSON payload: { answers: [...] }
  const parsed = parseJsonLoose(body)
  if (Array.isArray(parsed?.answers) && parsed.answers.length > 0) {
    return renderAsk({ questions, answers: parsed.answers })
  }

  // 2. Key-value / plain-text answer payload (Antigravity ask_question UI result)
  const cleaned = stripReceiptLines(stripInjectedMemory(body))
  if (!cleaned || isReceiptText(cleaned)) return ""
  if (/^(?:OK|cancelled|canceled|declined|no response)$/i.test(cleaned)) return ""

  if (questions.length === 1) {
    const prompt = String(questions[0]?.question ?? questions[0]?.header ?? "").trim()
    if (!prompt) return ""
    return [
      ...indentLines("- Q: ", prompt),
      ...indentLines("  A: ", cleaned),
    ].join("\n")
  }

  // Multiple questions with plain-text summary: preserve paired block cleanly
  const header = questions
    .map((q) => String(q?.question ?? q?.header ?? "").trim())
    .filter(Boolean)
    .join(" / ")
  if (!header) return ""
  return [
    ...indentLines("- Q: ", header),
    ...indentLines("  A: ", cleaned),
  ].join("\n")
}

function isUserEntry(entry) {
  if (entry.type === "USER_INPUT") {
    return entry.source === "USER_EXPLICIT" || entry.source === undefined
  }
  const role = entry.role ?? entry.message?.role
  return role === "user"
}

function isAssistantEntry(entry) {
  if (entry.type === "PLANNER_RESPONSE") return true
  const role = entry.role ?? entry.message?.role
  return role === "assistant" || role === "model"
}

function extractEntryText(entry) {
  const raw = entry.content ?? entry.text ?? entry.message?.content ?? entry.message?.text
  return typeof raw === "string" ? raw : ""
}

/**
 * Extract the decision layer from Antigravity transcript entries.
 *
 * @param {readonly object[]} entries - parsed entries carrying `_seq` (or `step_index`)
 * @param {{afterSeq?: number, toSeq?: number}} [options]
 * @returns {{markdown: string, segments: object[], stats: object, firstSeq: number|null, lastSeq: number|null, lastTime: number|null}}
 */
export function extractAntigravityDigest(entries, options = {}) {
  const afterSeq = Number.isFinite(options.afterSeq) ? options.afterSeq : -Infinity
  const toSeq = Number.isFinite(options.toSeq) ? options.toSeq : Infinity

  const normalized = (Array.isArray(entries) ? entries : []).map((entry, idx) => ({
    ...entry,
    _seq: typeof entry?._seq === "number" ? entry._seq : typeof entry?.step_index === "number" ? entry.step_index : idx,
    _time:
      typeof entry?._time === "number"
        ? entry._time
        : Number.isFinite(Date.parse(String(entry?.created_at ?? entry?.timestamp ?? "")))
          ? Date.parse(String(entry?.created_at ?? entry?.timestamp ?? ""))
          : undefined,
  }))

  const batch = normalized
    .filter((entry) => entry && typeof entry._seq === "number" && entry._seq > afterSeq && entry._seq <= toSeq)
    .sort((a, b) => a._seq - b._seq)

  const bySeq = new Map()
  for (const entry of batch) bySeq.set(entry._seq, entry)

  const segments = []
  let users = 0
  let askCount = 0
  let dropped = 0
  let lastTime = null

  for (const entry of batch) {
    if (typeof entry._time === "number") lastTime = entry._time

    if (isUserEntry(entry)) {
      const text = unwrapUserContent(extractEntryText(entry))
      if (!text || isReceiptText(text)) {
        dropped += 1
        continue
      }
      users += 1
      keepSegment(segments, { role: "user", text, seq: entry._seq })
      continue
    }

    if (isAssistantEntry(entry)) {
      let keptAny = false

      // Visible assistant prose ONLY (never `entry.thinking`).
      const prose = stripInjectedMemory(extractEntryText(entry)).trim()
      if (prose) {
        keepSegment(segments, { role: "assistant", text: prose, seq: entry._seq })
        keptAny = true
      }

      // Paired ask_question / ask_user_question exchanges.
      if (Array.isArray(entry.tool_calls)) {
        for (let tcIdx = 0; tcIdx < entry.tool_calls.length; tcIdx += 1) {
          const call = entry.tool_calls[tcIdx]
          if (!call || !ASK_TOOLS.has(call.name)) continue
          const questions = parseQuestionsArg(call.args)
          const resultStep = bySeq.get(entry._seq + 1 + tcIdx)
          if (!resultStep || isUserEntry(resultStep) || isAssistantEntry(resultStep)) continue
          const rendered = renderAntigravityAsk(questions, resultStep)
          if (!rendered) continue
          askCount += 1
          keepSegment(segments, { role: "ask", text: rendered, seq: entry._seq })
          keptAny = true
        }
      }

      if (!keptAny) dropped += 1
      continue
    }

    dropped += 1
  }

  const markdown = renderDigest(segments)
  return {
    markdown,
    segments,
    stats: { events: batch.length, users, asks: askCount, dropped, chars: markdown.length },
    firstSeq: batch.length ? batch[0]._seq : null,
    lastSeq: batch.length ? batch[batch.length - 1]._seq : null,
    lastTime,
  }
}
