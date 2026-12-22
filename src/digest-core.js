/**
 * Shared pure decision-layer helpers: receipt stripping, injected-tag removal,
 * Q&A rendering, segment merging, and markdown formatting.
 *
 * Zero filesystem, network, or host dependencies so both DSH and Antigravity
 * adapters produce the exact same memory bank style:
 *
 *   ## 用户
 *   ...
 *
 *   ## 助手
 *   ...
 *
 *   ## 问答
 *   - Q: ...
 *     A: ...
 */

/**
 * The one chat word that authorises work. It is a receipt, not content: a user
 * message that is only this word (trailing punctuation allowed) never enters
 * memory, and an answer whose custom text is only this word is a receipt too.
 */
export const AUTH_RECEIPT = /^执行[。．.、,，!！?？]*$/

export const SECTION_LABEL = { user: "用户", assistant: "助手", ask: "问答" }

/**
 * Injected memory/system tags from @vectorize-io/hindsight-coding-agents and
 * agent runtimes. Stripped before decision-layer extraction so recalled memory
 * is never re-ingested back into memory.
 */
export const MEMORY_TAG_RE =
  /<(hook_prompt|task-notification|system-reminder|side-sessions-event|ci-monitor-event|hindsight_memory|hindsight_memories|hindsight_bank|relevant_memories|user_feedback|hindsight_pages|hindsight_page_refresh|hindsight_knowledge|hindsight_knowledge_refresh|t3_code_instructions|runtime_info|assistant_citations)\b[\s\S]*?<\/\1>/g

export function stripInjectedMemory(text) {
  return String(text ?? "").replace(MEMORY_TAG_RE, "")
}

/** Whether `text` is exactly the authorisation receipt (trailing punctuation allowed). */
export function isReceiptText(text) {
  return typeof text === "string" && AUTH_RECEIPT.test(text.trim())
}

/**
 * Remove receipt-only lines from user text, leaving fenced code blocks alone.
 *
 * Approvals are often typed as the first or last line of a longer message
 * ("执行\n记得分清楚图片提示词和视频提示词") — remove that standalone line and
 * keep the rest verbatim. A `执行` line inside a fenced code block is code
 * being quoted, never a receipt.
 */
export function stripReceiptLines(text) {
  const kept = []
  let fenced = false
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      kept.push(line)
      continue
    }
    if (!fenced && isReceiptText(line)) continue
    kept.push(line)
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

/** Whether a rendered body still contains a standalone receipt line outside a fence. */
export function hasBareReceiptLine(markdown) {
  let fenced = false
  for (const line of String(markdown ?? "").split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      continue
    }
    if (!fenced && isReceiptText(line)) return true
  }
  return false
}

export function parseJsonLoose(value) {
  if (value && typeof value === "object") return value
  if (typeof value !== "string" || !value.trim()) return undefined
  try {
    return JSON.parse(value)
  } catch {
    const start = value.indexOf("{")
    const end = value.lastIndexOf("}")
    if (start === -1 || end <= start) return undefined
    try {
      return JSON.parse(value.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
}

/** An answer is a receipt when the user typed "执行" (optionally plus punctuation). */
export function isReceiptAnswer(answer) {
  return isReceiptText(answer?.custom)
}

export function answerText(answer) {
  const selected = Array.isArray(answer?.selected)
    ? answer.selected.filter((entry) => typeof entry === "string" && entry.trim())
    : []
  const custom = typeof answer?.custom === "string" ? answer.custom.trim() : ""
  const parts = [...selected.map((entry) => entry.trim())]
  if (custom && !isReceiptText(custom)) parts.push(custom)
  return parts.join("；")
}

export function indentLines(prefix, text) {
  const [first, ...rest] = String(text).split("\n")
  return [`${prefix}${first}`, ...rest.map((line) => `  ${line}`)]
}

/**
 * Render one structured ask exchange as Q/A lines, or "" when it must be dropped:
 * unparseable, unanswered, or every answer is an authorisation receipt.
 */
export function renderAsk(entry) {
  if (!entry || !Array.isArray(entry.answers) || entry.answers.length === 0) return ""
  if (entry.answers.every(isReceiptAnswer)) return ""
  const lines = []
  const questions = Array.isArray(entry.questions) ? entry.questions : []
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]
    const answer =
      question?.id !== undefined
        ? entry.answers.find((candidate) => candidate && candidate.id === question.id)
        : entry.answers[index]
    if (!answer) continue
    const value = typeof answer === "string"
      ? (isReceiptText(answer) ? "" : stripReceiptLines(answer))
      : answerText(answer)
    if (!value) continue
    const prompt = String(question?.question ?? question?.header ?? "").trim()
    if (!prompt) continue
    lines.push(...indentLines("- Q: ", prompt))
    lines.push(...indentLines("  A: ", value))
  }
  return lines.join("\n")
}

export function keepSegment(segments, segment) {
  const last = segments[segments.length - 1]
  if (last && last.role === segment.role) {
    last.text += "\n\n" + segment.text
    return
  }
  segments.push(segment)
}

/** Render ordered segments into the markdown body written to memory. */
export function renderDigest(segments) {
  const sections = []
  for (const segment of segments) {
    const label = SECTION_LABEL[segment.role]
    if (!label) continue
    sections.push(`## ${label}\n\n${segment.text}`)
  }
  return sections.join("\n\n")
}

/** One line of counters, stable enough for a test to assert on. */
export function statsLine(stats) {
  return `events=${stats.events} users=${stats.users} asks=${stats.asks} dropped=${stats.dropped} chars=${stats.chars}`
}
