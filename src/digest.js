/**
 * DSH decision-layer digest: DSH session events in, markdown out.
 *
 * Pure module — no filesystem, no network, no host objects.
 *
 * Contract:
 *   keep  user/message whose source.kind === "user"
 *   keep  assistant/message text blocks (never reasoning blocks)
 *   keep  ask_user_question calls paired with their tool/result answers
 *   drop  everything else, the literal receipt "执行", and receipt-only asks
 */

import {
  AUTH_RECEIPT,
  hasBareReceiptLine,
  isReceiptText,
  keepSegment,
  parseJsonLoose,
  renderAsk,
  renderDigest,
  statsLine,
  stripReceiptLines,
} from "./digest-core.js"

export { AUTH_RECEIPT, hasBareReceiptLine, isReceiptText, renderDigest, statsLine, stripReceiptLines }

/**
 * Concatenate the `text` blocks of a DSH message content array.
 * Reasoning and tool-call blocks are ignored by construction.
 */
export function textOf(blocks) {
  if (!Array.isArray(blocks)) return ""
  const parts = []
  for (const block of blocks) {
    if (block && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim())
    }
  }
  return parts.join("\n\n")
}

function parseQuestions(rawArguments) {
  const parsed = parseJsonLoose(rawArguments)
  const questions = parsed?.questions
  return Array.isArray(questions) ? questions : []
}

function parseAnswers(text) {
  const parsed = parseJsonLoose(text)
  const answers = parsed?.answers
  return Array.isArray(answers) ? answers : []
}

/**
 * Extract the decision layer from one ordered batch of DSH session events.
 *
 * @param {readonly object[]} events - session events carrying a numeric `seq`.
 * @param {{afterSeq?: number, toSeq?: number}} [options]
 * @returns {{markdown: string, segments: object[], stats: object, firstSeq: number|null, lastSeq: number|null}}
 */
export function extractDigest(events, options = {}) {
  const afterSeq = Number.isFinite(options.afterSeq) ? options.afterSeq : -Infinity
  const toSeq = Number.isFinite(options.toSeq) ? options.toSeq : Infinity
  const batch = (Array.isArray(events) ? events : [])
    .filter((event) => event && typeof event.seq === "number" && event.seq > afterSeq && event.seq <= toSeq)
    .sort((left, right) => left.seq - right.seq)

  const asks = new Map()
  for (const event of batch) {
    if (event.type === "tool/call" && event.data?.name === "ask_user_question") {
      const callId = event.data.callId
      if (typeof callId !== "string" || !callId) continue
      asks.set(callId, {
        callSeq: event.seq,
        questions: parseQuestions(event.data.arguments),
        answers: [],
      })
      continue
    }
    if (event.type === "tool/result") {
      const callId = event.data?.message?.source?.callId
      const entry = typeof callId === "string" ? asks.get(callId) : undefined
      if (!entry) continue
      entry.answers = parseAnswers(textOf(event.data.message.content))
    }
  }

  const segments = []
  let users = 0
  let askCount = 0
  let dropped = 0

  for (const event of batch) {
    if (event.type === "user/message") {
      if (event.data?.source?.kind !== "user") {
        dropped += 1
        continue
      }
      const text = stripReceiptLines(textOf(event.data.content))
      if (!text || isReceiptText(text)) {
        dropped += 1
        continue
      }
      users += 1
      keepSegment(segments, { role: "user", text, seq: event.seq })
      continue
    }
    if (event.type === "assistant/message") {
      const text = textOf(event.data?.message?.content)
      if (!text) {
        dropped += 1
        continue
      }
      keepSegment(segments, { role: "assistant", text, seq: event.seq })
      continue
    }
    if (event.type === "tool/call" && event.data?.name === "ask_user_question") {
      const rendered = renderAsk(asks.get(event.data.callId))
      if (!rendered) {
        dropped += 1
        continue
      }
      askCount += 1
      keepSegment(segments, { role: "ask", text: rendered, seq: event.seq })
      continue
    }
    dropped += 1
  }

  const markdown = renderDigest(segments)
  return {
    markdown,
    segments,
    stats: { events: batch.length, users, asks: askCount, dropped, chars: markdown.length },
    firstSeq: batch.length ? batch[0].seq : null,
    lastSeq: batch.length ? batch[batch.length - 1].seq : null,
  }
}
