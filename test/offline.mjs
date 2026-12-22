#!/usr/bin/env node
/**
 * Dual-host offline acceptance harness (DSH + Antigravity) — no live host,
 * no real network, no real bank.
 *
 *   node test/offline.mjs [--log <dsh-session|antigravity-transcript>]
 *
 * Exit code 0 = every check passed; 1 = at least one failed.
 */

import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { zstdDecompressSync } from "node:zlib"

import { isOptedIn, mappedBank } from "../src/official-gate.js"
import {
  extractAntigravityDigest,
  hasBareReceiptLine,
  parseAntigravityJsonl,
  readAntigravityTranscriptFile,
  resolveTranscriptFile,
} from "../src/transcript-antigravity.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

const results = []

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new Error(`${message}: expected ${right}, got ${left}`)
}

async function test(name, body) {
  try {
    await body()
    results.push({ name, ok: true })
    console.log(`ok   ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// shared test helpers
// ---------------------------------------------------------------------------

const BOOT = Date.now()
const HOUR = 3600_000

function makeEnv(extraConfig = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "agent-digest-home-"))
  const cwd = mkdtempSync(path.join(tmpdir(), "agent-digest-cwd-"))
  const data = path.join(home, "agy-data")
  const configPath = path.join(home, "official-config.json")
  process.env.HINDSIGHT_CONFIG = configPath
  process.env.DSH_HOME = home
  process.env.AGENT_HINDSIGHT_DIGEST_DATA = data
  writeFileSync(
    configPath,
    JSON.stringify({
      serverMode: "self-hosted",
      apiUrl: "http://digest.invalid:39197",
      apiToken: "test-token-000000000000",
      bankIdTemplate: "coding-agent::{gitProject}",
      retainSessions: false,
      ...extraConfig,
    })
  )
  return { home, cwd, data, configPath }
}

function readOfficialConfig(configPath) {
  return JSON.parse(readFileSync(configPath, "utf8"))
}

function writeOfficialConfig(configPath, config) {
  writeFileSync(configPath, JSON.stringify(config))
}

function readDshState(home) {
  return JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
}

async function freshDshModule(home) {
  process.env.DSH_HOME = home
  return import(`${path.join(ROOT, "index.js")}?case=${Math.random().toString(36).slice(2)}`)
}

async function freshAgyRuntime(data) {
  process.env.AGENT_HINDSIGHT_DIGEST_DATA = data
  return import(`${path.join(ROOT, "src", "antigravity-runtime.js")}?case=${Math.random().toString(36).slice(2)}`)
}

function jsonResponse(status, body = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  }
}

function stubFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    return handler(call, calls.length)
  }
  return calls
}

const realFetch = globalThis.fetch
const realConsole = { error: console.error, warn: console.warn }
const realStderrWrite = process.stderr.write.bind(process.stderr)
let logs = []

function captureLogs() {
  logs = []
  console.error = (...args) => logs.push(args.join(" "))
  console.warn = (...args) => logs.push(args.join(" "))
  process.stderr.write = (chunk) => {
    logs.push(String(chunk))
    return true
  }
}

function restoreAll() {
  globalThis.fetch = realFetch
  console.error = realConsole.error
  console.warn = realConsole.warn
  process.stderr.write = realStderrWrite
}

// ---------------------------------------------------------------------------
// DSH fixtures
// ---------------------------------------------------------------------------

function userEvent(seq, text, time = BOOT + 1000) {
  return { type: "user/message", seq, time, data: { source: { kind: "user" }, content: [{ type: "text", text }] } }
}

function assistantEvent(seq, text, time = BOOT + 1000) {
  return {
    type: "assistant/message",
    seq,
    time,
    data: { message: { content: [{ type: "reasoning", text: "hidden" }, { type: "text", text }] } },
  }
}

function askCall(seq, callId, question) {
  return {
    type: "tool/call",
    seq,
    time: BOOT + 1000,
    data: { name: "ask_user_question", callId, arguments: JSON.stringify({ questions: [{ id: "q1", question }] }) },
  }
}

function askResult(seq, callId, answers) {
  return {
    type: "tool/result",
    seq,
    time: BOOT + 1000,
    data: { message: { source: { kind: "tool", callId }, content: [{ type: "text", text: JSON.stringify({ answers }) }] } },
  }
}

function fakeAgent({ id, cwd, events, origin, inherited = 0 }) {
  return { id, session: { header: { id, cwd, origin }, inheritedEventCount: inherited, readEvents: async () => events } }
}

function bankUrl(cwd, suffix = "") {
  const bank = `coding-agent::${path.basename(cwd)}`
  return `http://digest.invalid:39197/v1/default/banks/${encodeURIComponent(bank)}${suffix}`
}

// ---------------------------------------------------------------------------
// Antigravity fixtures
// ---------------------------------------------------------------------------

function agyUserStep(step_index, text, created_at = new Date(BOOT + 5000).toISOString(), source = "USER_EXPLICIT") {
  return {
    step_index,
    source,
    type: "USER_INPUT",
    status: "DONE",
    created_at,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-22T15:00:00+08:00.\n</ADDITIONAL_METADATA>`,
  }
}

function agyPlannerStep(step_index, { content, thinking = "internal secret thought", tool_calls } = {}, created_at = new Date(BOOT + 6000).toISOString()) {
  return {
    step_index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at,
    ...(content !== undefined ? { content } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(tool_calls !== undefined ? { tool_calls } : {}),
  }
}

function agyGenericStep(step_index, content, created_at = new Date(BOOT + 6500).toISOString()) {
  return {
    step_index,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at,
    content: `Created At: 2026-12-22T15:00:00+08:00\nCompleted At: 2026-12-22T15:00:01+08:00\n${content}`,
  }
}

function writeTranscript(dir, entries, { writeFull = true } = {}) {
  const logsDir = path.join(dir, "logs")
  mkdirSync(logsDir, { recursive: true })
  const compactPath = path.join(logsDir, "transcript.jsonl")
  const fullPath = path.join(logsDir, "transcript_full.jsonl")
  const jsonl = entries.map((e) => JSON.stringify(e)).join("\n") + "\n"
  if (writeFull) {
    writeFileSync(fullPath, jsonl)
    // Compact file simulates truncated content to verify we prefer transcript_full.jsonl
    const truncated = entries.map((e) =>
      e.type === "PLANNER_RESPONSE" && e.content
        ? { ...e, content: `${e.content.slice(0, 6)}\n<truncated 999 bytes>`, truncated_fields: ["content"] }
        : e
    )
    writeFileSync(compactPath, truncated.map((e) => JSON.stringify(e)).join("\n") + "\n")
  } else {
    writeFileSync(compactPath, jsonl)
  }
  return { compactPath, fullPath }
}

// ===========================================================================
// PART 1: DSH WRITE & WHITELIST CONTRACT
// ===========================================================================

await test("[DSH] new session appends decision layer, strips receipts, excludes tools/reasoning", async () => {
  const { home, cwd } = makeEnv()
  const mod = await freshDshModule(home)
  const canary = "CANARY-DSH-SECRET"
  const events = [
    { type: "user/message", seq: 0, time: BOOT + 1000, data: { source: { kind: "agent-instructions" }, content: [{ type: "text", text: canary }] } },
    userEvent(1, "执行\n记忆写入模式怎么定？"),
    { type: "tool/call", seq: 2, time: BOOT + 1000, data: { name: "bash", callId: "c1", arguments: JSON.stringify({ canary }) } },
    { type: "tool/result", seq: 3, time: BOOT + 1000, data: { message: { source: { callId: "c1" }, content: [{ type: "text", text: canary }] } } },
    askCall(4, "ask1", "采用哪个方案？"),
    askResult(5, "ask1", [{ id: "q1", selected: ["方案 B"] }]),
    assistantEvent(6, "只保留决策层。"),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "dsh-1", cwd, events }))
  equal(calls.length, 1, "one POST")
  equal(calls[0].url, bankUrl(cwd, "/memories"), "bank URL")
  const item = calls[0].body.items[0]
  equal(item.document_id, "conversation:dsh-1", "document_id")
  equal(item.update_mode, "append", "update_mode")
  equal(item.tags, ["source:conversation", "harness:dsh"], "tags")
  check(item.content.includes("记忆写入模式怎么定？"), "user text kept")
  check(!/^执行$/m.test(item.content), "bare receipt line stripped")
  check(item.content.includes("## 问答") && item.content.includes("方案 B"), "substantive ask kept")
  check(item.content.includes("只保留决策层。"), "assistant text kept")
  check(!item.content.includes(canary) && !item.content.includes("hidden"), "no noise or reasoning leaked")
  equal(readDshState(home).sessions["dsh-1"].seq, 6, "cursor advanced")
})

await test("[DSH] pre-boot history is not backfilled while post-boot turn is kept", async () => {
  const { home, cwd } = makeEnv()
  const mod = await freshDshModule(home)
  const live = Date.now() + 50
  const events = [
    userEvent(0, "历史旧消息", BOOT - HOUR),
    assistantEvent(1, "历史旧回答", BOOT - HOUR),
    userEvent(2, "启动后的新问题", live),
    assistantEvent(3, "启动后的新回答", live + 10),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "dsh-resumed", cwd, events }))
  equal(calls.length, 1, "one POST")
  const content = calls[0].body.items[0].content
  check(!content.includes("历史旧消息"), "history excluded")
  check(content.includes("启动后的新问题"), "live turn included")
})

await test("[DSH] optInOnly whitelist gates uploads and never backfills after later approval", async () => {
  const { home, cwd, configPath } = makeEnv({ optInOnly: true, optInPaths: [] })
  const mod = await freshDshModule(home)
  const events = [userEvent(0, "白名单外的话"), assistantEvent(1, "白名单外回答")]
  const agent = fakeAgent({ id: "dsh-optin", cwd, events })
  const calls = stubFetch(() => jsonResponse(200))

  await mod.flush(agent)
  equal(calls.length, 0, "no HTTP call outside whitelist")
  equal(readDshState(home).sessions["dsh-optin"].seq, 1, "cursor moved past skipped turn")

  writeOfficialConfig(configPath, { ...readOfficialConfig(configPath), optInOnly: true, optInPaths: [cwd] })
  events.push(userEvent(2, "加入白名单后的话"), assistantEvent(3, "加入后回答"))
  await mod.flush(agent)
  equal(calls.length, 1, "writes after approval")
  const content = calls[0].body.items[0].content
  check(content.includes("加入白名单后的话") && !content.includes("白名单外的话"), "no backfill on late approval")
})

await test("[DSH] failed write retries with identical operation_id and 404 creates bank", async () => {
  const { home, cwd } = makeEnv()
  const mod = await freshDshModule(home)
  const events = [userEvent(0, "重试问题"), assistantEvent(1, "重试回答")]
  const agent = fakeAgent({ id: "dsh-retry", cwd, events })

  let step = 0
  const calls = stubFetch((call) => {
    step += 1
    if (step === 1) throw new Error("network down")
    if (call.method === "PUT") return jsonResponse(200)
    if (step === 2) return jsonResponse(404)
    return jsonResponse(200)
  })

  await mod.flush(agent)
  equal(readDshState(home).sessions["dsh-retry"].seq, -1, "cursor stays before failed turn")
  check(Boolean(readDshState(home).sessions["dsh-retry"].pending), "pending stored")

  await mod.flush(agent)
  equal(calls.map((c) => c.method), ["POST", "POST", "PUT", "POST"], "retry + 404 create + retry")
  equal(calls[0].body.operation_id, calls[1].body.operation_id, "same operation_id on retry")
  equal(readDshState(home).sessions["dsh-retry"].seq, 1, "cursor advanced after success")
})

await test("[DSH] subagent session is skipped and apply() wires lifecycle hooks safely", async () => {
  const { home, cwd } = makeEnv()
  const mod = await freshDshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "dsh-sub", cwd, events: [userEvent(0, "子任务")], origin: "subagent" }))
  equal(calls.length, 0, "subagent skipped")

  const handlers = new Map()
  mod.apply({ on: (ev, fn) => handlers.set(ev, fn) })
  check(handlers.has("agent/turn-stopping") && handlers.has("session/event") && handlers.has("agent/disposed"), "all hooks wired")
  await handlers.get("agent/turn-stopping")({ agent: null })
})

// ===========================================================================
// PART 2: ANTIGRAVITY TRANSCRIPT & HOOK CONTRACT
// ===========================================================================

await test("[AGY] prefers transcript_full.jsonl over truncated transcript.jsonl", async () => {
  const { home, cwd, data } = makeEnv()
  const agy = await freshAgyRuntime(data)
  const longReply = "这是一段完整的助手决策层回复，包含关键架构选型与约定，绝对不应该被 compact transcript 截断。"
  const { compactPath, fullPath } = writeTranscript(home, [
    agyUserStep(0, "我们用什么架构？"),
    agyPlannerStep(1, { content: longReply, thinking: "CANARY-THINKING-SHOULD-NEVER-LEAK" }),
  ])
  equal(resolveTranscriptFile(compactPath), fullPath, "resolved to transcript_full.jsonl")
  const calls = stubFetch(() => jsonResponse(200))
  await agy.handleSessionStart({ conversationId: "conv-full", workspacePaths: [cwd] })
  const out = await agy.handleStop({
    conversationId: "conv-full",
    workspacePaths: [cwd],
    transcriptPath: compactPath,
    terminationReason: "NO_TOOL_CALL",
  })
  equal(out, { decision: "allow" }, "strict Stop protojson output")
  equal(calls.length, 1, "one POST")
  const item = calls[0].body.items[0]
  equal(item.document_id, "conversation:conv-full", "document_id")
  equal(item.update_mode, "append", "update_mode")
  equal(item.tags, ["source:conversation", "harness:antigravity-cli"], "antigravity-cli harness tag")
  check(item.content.includes(longReply), "full untruncated assistant reply written")
  check(!item.content.includes("CANARY-THINKING"), "thinking never enters memory")
  check(!item.content.includes("ADDITIONAL_METADATA"), "metadata wrapper stripped")
})

await test("[AGY] filters tools, non-USER_EXPLICIT injections, receipts, and keeps substantive ask_question", async () => {
  const { home, cwd, data } = makeEnv()
  const agy = await freshAgyRuntime(data)
  const canary = "CANARY-AGY-NOISE-9f3a"
  const { compactPath } = writeTranscript(home, [
    { step_index: 0, source: "SYSTEM", type: "USER_INPUT", status: "DONE", created_at: new Date(BOOT + 1000).toISOString(), content: canary },
    agyUserStep(1, "执行\n请帮我设计白名单机制\n```sh\n执行\n```"),
    agyPlannerStep(2, {
      thinking: canary,
      tool_calls: [
        { name: "run_command", args: { CommandLine: `echo ${canary}` } },
        { name: "ask_question", args: { questions: [{ question: "需要保留白名单吗？", options: ["保留", "关闭"] }] } },
        { name: "ask_question", args: { questions: [{ question: "确认执行？", options: ["好"] }] } },
      ],
    }),
    agyGenericStep(3, canary),
    agyGenericStep(4, "保留，不是所有工作区都要上传"),
    agyGenericStep(5, "执行"),
    agyPlannerStep(6, { content: "好的，已保留 optInOnly / optInPaths 白名单机制。<hindsight_memories>injected</hindsight_memories>" }),
  ])
  const calls = stubFetch(() => jsonResponse(200))
  await agy.handleSessionStart({ conversationId: "conv-filter", workspacePaths: [cwd] })
  await agy.handleStop({ conversationId: "conv-filter", workspacePaths: [cwd], transcriptPath: compactPath })

  equal(calls.length, 1, "one POST")
  const content = calls[0].body.items[0].content
  check(!content.includes(canary), "no system/tool/thinking noise leaked")
  check(!content.includes("hindsight_memories") && !content.includes("injected"), "injected memory tags stripped")
  check(content.includes("请帮我设计白名单机制"), "real user text kept")
  check(content.includes("```sh\n执行\n```"), "fenced code block preserved")
  check(!hasBareReceiptLine(content), "no bare receipt line outside code fence")
  check(content.includes("## 问答"), "ask section present")
  check(content.includes("- Q: 需要保留白名单吗？"), "substantive question kept")
  check(content.includes("  A: 保留，不是所有工作区都要上传"), "substantive answer kept")
  check(!content.includes("确认执行？"), "receipt-only ask dropped")
  check(content.includes("好的，已保留 optInOnly / optInPaths 白名单机制。"), "assistant prose kept")
})

await test("[AGY] workspacePaths[0] wins over cwd and matches official bank resolution", async () => {
  const { home, cwd, data } = makeEnv()
  const otherCwd = mkdtempSync(path.join(tmpdir(), "agent-digest-other-"))
  const agy = await freshAgyRuntime(data)
  const { compactPath } = writeTranscript(home, [
    agyUserStep(0, "工作区路径优先"),
    agyPlannerStep(1, { content: "收到" }),
  ])
  const calls = stubFetch(() => jsonResponse(200))
  await agy.handleSessionStart({ conversationId: "conv-ws", workspacePaths: [cwd], cwd: otherCwd })
  await agy.handleStop({ conversationId: "conv-ws", workspacePaths: [cwd], cwd: otherCwd, transcriptPath: compactPath })
  equal(calls.length, 1, "one POST")
  equal(calls[0].url, bankUrl(cwd, "/memories"), "workspacePaths[0] used for bank")
})

await test("[AGY] optInOnly whitelist blocks unapproved workspaces and never backfills later", async () => {
  const { home, cwd, data, configPath } = makeEnv({ optInOnly: true, optInPaths: [] })
  const agy = await freshAgyRuntime(data)
  const entries = [agyUserStep(0, "未批准工作区的话"), agyPlannerStep(1, { content: "未批准回答" })]
  let { compactPath } = writeTranscript(home, entries)
  const calls = stubFetch(() => jsonResponse(200))

  await agy.handleSessionStart({ conversationId: "conv-wl", workspacePaths: [cwd] })
  await agy.handleStop({ conversationId: "conv-wl", workspacePaths: [cwd], transcriptPath: compactPath })
  equal(calls.length, 0, "zero HTTP calls outside whitelist")
  equal(agy.loadSessionRecord("conv-wl").seq, 1, "cursor advanced past skipped steps")

  // Approve workspace later -> only subsequent turns upload
  writeOfficialConfig(configPath, { ...readOfficialConfig(configPath), optInOnly: true, optInPaths: [cwd] })
  entries.push(agyUserStep(2, "批准后的新问题"), agyPlannerStep(3, { content: "批准后的新回答" }))
  ;({ compactPath } = writeTranscript(home, entries))
  await agy.handleStop({ conversationId: "conv-wl", workspacePaths: [cwd], transcriptPath: compactPath })
  equal(calls.length, 1, "uploads after approval")
  const content = calls[0].body.items[0].content
  check(content.includes("批准后的新问题") && !content.includes("未批准工作区的话"), "no backfill of earlier unapproved turns")
})

await test("[AGY] mapPathToBank, worktree folding, requireGitRepo, and harnesses.antigravity-cli override work", async () => {
  const { home, data, configPath } = makeEnv({ optInOnly: true, optInPaths: [], requireGitRepo: true })
  const main = mkdtempSync(path.join(tmpdir(), "agy-main-"))
  const wtParent = mkdtempSync(path.join(tmpdir(), "agy-wt-"))
  const wt = path.join(wtParent, "linked")
  const nonGit = mkdtempSync(path.join(tmpdir(), "agy-nogit-"))
  const git = (args, dir) =>
    execFileSync("git", args, {
      cwd: dir,
      stdio: "ignore",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@invalid" },
    })
  git(["init", "-q", "-b", "feat/dual-host"], main)
  git(["commit", "--allow-empty", "-qm", "init"], main)
  git(["worktree", "add", "-q", "--detach", wt], main)

  writeOfficialConfig(configPath, {
    ...readOfficialConfig(configPath),
    optInOnly: true,
    optInPaths: [nonGit],
    requireGitRepo: true,
    harnesses: {
      "antigravity-cli": {
        mapPathToBank: { [main]: "team::dual-wt" },
      },
    },
  })

  const agy = await freshAgyRuntime(data)
  const { compactPath } = writeTranscript(home, [agyUserStep(0, "worktree 测试"), agyPlannerStep(1, { content: "好的" })])
  const calls = stubFetch(() => jsonResponse(200))

  // nonGit is in optInPaths, but requireGitRepo:true blocks it
  await agy.handleSessionStart({ conversationId: "conv-nogit", workspacePaths: [nonGit] })
  await agy.handleStop({ conversationId: "conv-nogit", workspacePaths: [nonGit], transcriptPath: compactPath })
  equal(calls.length, 0, "requireGitRepo blocks non-git directory")

  // linked worktree inherits main's mapPathToBank and gets detached branch tag
  await agy.handleSessionStart({ conversationId: "conv-wt", workspacePaths: [wt] })
  await agy.handleStop({ conversationId: "conv-wt", workspacePaths: [wt], transcriptPath: compactPath })
  equal(calls.length, 1, "linked worktree approved via main checkout")
  check(calls[0].url.includes(encodeURIComponent("team::dual-wt")), "mapped bank from harnesses.antigravity-cli used")
  equal(calls[0].body.items[0].tags, ["source:conversation", "harness:antigravity-cli", "branch:detached"], "detached branch tag stamped")
})

await test("[AGY] pre-install history is not backfilled when Stop meets an unseen older conversation", async () => {
  const { home, cwd, data } = makeEnv()
  const agy = await freshAgyRuntime(data)
  // Initialize installedAt baseline = now
  const meta = agy.loadOrInitMeta(BOOT)
  const oldTs = new Date(Date.parse(meta.installedAt) - HOUR).toISOString()
  const newTs = new Date(Date.parse(meta.installedAt) + 5000).toISOString()

  const { compactPath } = writeTranscript(home, [
    agyUserStep(0, "安装之前的老对话", oldTs),
    agyPlannerStep(1, { content: "安装之前的老回答" }, oldTs),
    agyUserStep(2, "安装之后继续发的新问题", newTs),
    agyPlannerStep(3, { content: "安装之后的新回答" }, newTs),
  ])
  const calls = stubFetch(() => jsonResponse(200))
  await agy.handleStop({ conversationId: "conv-old", workspacePaths: [cwd], transcriptPath: compactPath })
  equal(calls.length, 1, "one POST")
  const content = calls[0].body.items[0].content
  check(!content.includes("安装之前的老对话"), "pre-install turns skipped")
  check(content.includes("安装之后继续发的新问题"), "post-install turn uploaded")
  equal(agy.loadSessionRecord("conv-old").skippedBackfill, true, "skippedBackfill flagged")
})

await test("[AGY] failed write is persisted as pending and replayed by another session with same operation_id", async () => {
  const { home, cwd, data } = makeEnv()
  const agy = await freshAgyRuntime(data)
  const { compactPath: pathA } = writeTranscript(path.join(home, "a"), [agyUserStep(0, "会话 A 失败一次"), agyPlannerStep(1, { content: "答 A" })])
  const { compactPath: pathB } = writeTranscript(path.join(home, "b"), [agyUserStep(0, "会话 B 正常"), agyPlannerStep(1, { content: "答 B" })])

  let failFirst = true
  const calls = stubFetch(() => {
    if (failFirst) {
      failFirst = false
      throw new Error("ECONNRESET")
    }
    return jsonResponse(200)
  })

  await agy.handleSessionStart({ conversationId: "conv-a", workspacePaths: [cwd] })
  await agy.handleStop({ conversationId: "conv-a", workspacePaths: [cwd], transcriptPath: pathA })
  equal(calls.length, 1, "first attempt failed")
  check(Boolean(agy.loadSessionRecord("conv-a").pending), "pending saved for conv-a")

  // SessionStart of conv-b replays conv-a's orphan pending!
  await agy.handleSessionStart({ conversationId: "conv-b", workspacePaths: [cwd] })
  equal(calls.length, 2, "SessionStart replayed conv-a")
  equal(calls[0].body.operation_id, calls[1].body.operation_id, "same operation_id on orphan replay")
  check(!agy.loadSessionRecord("conv-a").pending, "conv-a pending cleared")

  await agy.handleStop({ conversationId: "conv-b", workspacePaths: [cwd], transcriptPath: pathB })
  equal(calls.length, 3, "conv-b wrote cleanly without re-sending conv-a")
})

await test("[AGY] subagent events and tool-only turns make zero requests; token is redacted in logs", async () => {
  const { home, cwd, data } = makeEnv()
  const agy = await freshAgyRuntime(data)
  const { compactPath } = writeTranscript(home, [agyUserStep(0, "子智能体"), agyPlannerStep(1, { content: "答" })])
  const calls = stubFetch(() => jsonResponse(500, { detail: "leaked test-token-000000000000" }))

  await agy.handleStop({ conversationId: "conv-sub", isSubagent: true, workspacePaths: [cwd], transcriptPath: compactPath })
  equal(calls.length, 0, "subagent event skipped")

  // Real turn triggers 500 -> verify token is redacted in stderr/log
  captureLogs()
  await agy.handleSessionStart({ conversationId: "conv-err", workspacePaths: [cwd] })
  await agy.handleStop({ conversationId: "conv-err", workspacePaths: [cwd], transcriptPath: compactPath })
  restoreAll()
  check(logs.length > 0, "error logged")
  for (const line of logs) check(!line.includes("test-token-000000000000"), `token leaked: ${line}`)
})

await test("[AGY] CLI hooks/session-start.js and hooks/stop.js emit strict protojson and fail open on bad stdin", async () => {
  const { data, configPath } = makeEnv({ optInOnly: true, optInPaths: [] })
  const env = { ...process.env, HINDSIGHT_CONFIG: configPath, AGENT_HINDSIGHT_DIGEST_DATA: data }

  const startOut = execFileSync("node", [path.join(ROOT, "hooks", "session-start.js")], {
    input: "{bad json",
    encoding: "utf8",
    env,
  }).trim()
  equal(JSON.parse(startOut), {}, "session-start.js emits {} even on malformed stdin")

  const stopOut = execFileSync("node", [path.join(ROOT, "hooks", "stop.js")], {
    input: "{bad json",
    encoding: "utf8",
    env,
  }).trim()
  equal(JSON.parse(stopOut), { decision: "allow" }, "stop.js emits {decision:'allow'} even on malformed stdin")
})

await test("[Shared] optInPaths expands ~ and checks directory boundaries", async () => {
  const homeRelative = path.relative(homedir(), ROOT)
  if (homeRelative.startsWith("..") || path.isAbsolute(homeRelative)) return
  const config = { optInOnly: true, optInPaths: [`~${path.sep}${homeRelative}`], resolveWorktrees: false }
  check(isOptedIn(config, ROOT), "~ path approves ROOT")
  check(!isOptedIn(config, `${ROOT}-sibling`), "string prefix sibling rejected")
  equal(mappedBank({ mapPathToBank: { [`~${path.sep}${homeRelative}`]: "team::tilde" }, resolveWorktrees: false }, ROOT), "team::tilde", "~ mapping works")
})

// ===========================================================================
// PART 3: OPTIONAL REAL-LOG CHECK (--log <file>)
// ===========================================================================

const logIndex = process.argv.indexOf("--log")
const logPath = logIndex === -1 ? undefined : process.argv[logIndex + 1]

if (logPath) {
  const raw = readFileSync(logPath)
  const compressed = raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd
  const text = compressed ? zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8")
  const first = JSON.parse(text.split("\n").map((l) => l.trim()).find(Boolean))

  if (first?.type === "session") {
    const { extractDigest } = await import(path.join(ROOT, "src", "digest.js"))
    const [, ...events] = text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l))
    const whole = extractDigest(events.filter((e) => typeof e.seq === "number"))
    await test("real DSH log renders clean decision layer", async () => {
      check(whole.markdown.length > 0, "non-empty markdown")
      check(!hasBareReceiptLine(whole.markdown), "no bare receipt lines")
    })
  } else {
    const { entries } = readAntigravityTranscriptFile(logPath)
    const whole = extractAntigravityDigest(entries)
    await test("real Antigravity transcript renders clean decision layer without thinking/tool noise", async () => {
      check(whole.markdown.length > 0, "non-empty markdown")
      check(whole.stats.users > 0, "captured user turns")
      const userSegments = whole.segments.filter((s) => s.role === "user")
      for (const seg of userSegments) {
        check(!seg.text.includes("<USER_REQUEST>"), "unwrapped USER_REQUEST in user segment")
        check(!seg.text.includes("<ADDITIONAL_METADATA>"), "stripped ADDITIONAL_METADATA in user segment")
        check(!seg.text.includes("<USER_SETTINGS_CHANGE>"), "stripped USER_SETTINGS_CHANGE in user segment")
      }
      check(!whole.markdown.includes("Created At:"), "no GENERIC tool timestamps leaked")
      check(!hasBareReceiptLine(whole.markdown), "no bare receipt lines")
      const empty = extractAntigravityDigest(entries, { afterSeq: whole.lastSeq })
      equal(empty.markdown, "", "cursor at end produces empty digest")
    })
  }
}

restoreAll()
const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(` - ${entry.name}: ${entry.error}`)
  process.exit(1)
}
