# agent-hindsight-digest

Dual-host (**DeepSeek Harness + Antigravity**) memory writer plugin that appends
**only the decision layer** of each turn to a [Hindsight](https://github.com/vectorize-io/hindsight)
bank: what you typed, what the assistant replied, and substantive Q&A exchanges.
Tool calls, tool results, reasoning/thinking blocks, and injected context never
enter memory.

Designed to coexist cleanly with `@vectorize-io/hindsight-coding-agents`:
- **Read path**: handled by `@vectorize-io/hindsight-coding-agents` (`autoInject: "recall"`, MCP tools, skills)
- **Write path**: owned exclusively by `agent-hindsight-digest` (with `retainSessions: false` in `~/.hindsight/coding-agent.json`)
- **Shared memory & whitelist**: both hosts read `~/.hindsight/coding-agent.json`, resolve the same `coding-agent::{gitProject}` bank, and obey the exact same `optInOnly` / `optInPaths` / `mapPathToBank` / `requireGitRepo` whitelist.

## What is kept

Rendered body appended turn by turn into `conversation:<sessionId>`:

```markdown
## 用户
...

## 助手
...

## 问答
- Q: 需要保留白名单吗？
  A: 保留，不是所有工作区都要上传
```

- Standalone `执行` approval receipts (with optional trailing punctuation) are dropped; fenced code blocks are never altered.
- Receipt-only Q&A exchanges are dropped whole; substantive selections/answers are kept.
- In Antigravity, sibling `transcript_full.jsonl` is preferred over compact `transcript.jsonl` so long messages are never truncated, and `thinking` / `GENERIC` tool outputs / non-`USER_EXPLICIT` injections are strictly excluded.

## Shared configuration & whitelist

Resolution order (identical to `@vectorize-io/hindsight-coding-agents@0.10.1`):
1. Environment variables (`HINDSIGHT_API_URL`, `HINDSIGHT_API_TOKEN`, `HINDSIGHT_OPT_IN_ONLY`, `HINDSIGHT_OPT_IN_PATHS`, `HINDSIGHT_REQUIRE_GIT_REPO`, `HINDSIGHT_RETAIN_SESSIONS`, …)
2. `$HINDSIGHT_CONFIG` (default `~/.hindsight/coding-agent.json`)
3. `harnesses.<harness>` (`harnesses.dsh` for DSH, `harnesses["antigravity-cli"]` for Antigravity)
4. `paths.<prefix>` and `banks.<resolvedBankId>` overrides

Workspaces outside `optInPaths` / `mapPathToBank` when `optInOnly: true` are completely inert (zero HTTP requests, cursor advances so later approval never backfills old turns).

## Install

### Antigravity

1. Install the official read path (keep `retainSessions: false` in `~/.hindsight/coding-agent.json`):
   ```sh
   npx @vectorize-io/hindsight-coding-agents install antigravity-cli
   ```
2. Install this plugin into `~/.gemini/config/plugins/agent-hindsight-digest` (symlink or copy):
   ```sh
   ln -s /Users/yanhongbin/dsh-plugin/agent-hindsight-digest ~/.gemini/config/plugins/agent-hindsight-digest
   ```
   Antigravity automatically discovers `plugin.json` and merges root `hooks.json` (`SessionStart` + `Stop`) alongside the official global `hooks.json`.

### DeepSeek Harness (DSH)

Register `agent-hindsight-digest` in your profile's `package.json` (`dependencies` + `dsh.profile.bundles`, replacing `dsh-hindsight-digest` so only one `id: hindsight-digest` row is mounted), then restart DSH.

## Verify & operate

```sh
# Syntax check
npm run check

# Offline acceptance tests (DSH + Antigravity)
npm test

# Offline preview against a real DSH log or Antigravity transcript
node bin/selftest.js /path/to/transcript.jsonl

# Dual-host compatibility & whitelist report
node bin/compat.js --cwd /path/to/workspace
```
