# 安装指南（Antigravity + DeepSeek Harness 双宿主）

`agent-hindsight-digest` 是 **Antigravity** 与 **DeepSeek Harness (DSH)** 共用的记忆库写入插件：
- **读路径（召回/检索/MCP 工具）**：由官方插件 `@vectorize-io/hindsight-coding-agents` 负责。
- **写路径（仅写入决策层）**：由本插件负责（用户发言、助手正文、`ask_question` / `ask_user_question` 有效问答，过滤 `执行` 回执、思考过程与工具日志）。
- **共享配置**：两端共用 `~/.hindsight/coding-agent.json`，通过 `retainSessions: false` 关闭官方写入，避免重复写入同一会话文档。

---

## 一、前置条件

1. **Node.js >= 22**（使用原生 `fetch` 与 `node:zlib`）。
2. **获取本仓库**（如果尚未克隆）：
   ```sh
   git clone git@github.com:744855705/agent-hindsight-digest.git ~/dsh-plugin/agent-hindsight-digest
   ```
3. **确认共享配置文件 `~/.hindsight/coding-agent.json`**：
   ```jsonc
   {
     "serverMode": "self-hosted",
     "apiUrl": "http://your-hindsight-server:39197",
     "apiToken": "your-api-token",
     "bankIdTemplate": "coding-agent::{gitProject}",
     "autoInject": "recall",
     "retainSessions": false,
     "optInOnly": true,
     "optInPaths": [
       "~/your-project-1",
       "~/your-project-2"
     ]
   }
   ```
   - **`retainSessions: false`（必选）**：关闭官方插件的会话写入，将写权限交给本插件。
   - **`optInOnly: true` + `optInPaths`（按需）**：开启白名单后，只有匹配的工作区才会上传记忆，未在白名单内的目录完全静默且不会在后续加入时回填历史。

---

## 二、在 Antigravity 中安装

### 1. 安装官方读路径

使用 `@vectorize-io/hindsight-coding-agents` 为 `antigravity-cli` 写入全局 Hook（`PreInvocation` 读回忆）与 MCP 服务：

```sh
npx @vectorize-io/hindsight-coding-agents install antigravity-cli
```

> 说明：桌面端 Antigravity 2.0 与 `agy` CLI 共用 `~/.gemini/config/`。如果本机未安装 `agy` 命令，`install all` 会跳过它，因此需显式指定 `antigravity-cli`。

该命令会自动配置：
- `~/.gemini/config/hooks.json`
- `~/.gemini/config/mcp_config.json`
- `~/.gemini/config/skills/hindsight-coding-agent*`

### 2. 安装本写入插件

将本仓库软链接（或复制）到 Antigravity 的全局插件目录：

```sh
mkdir -p ~/.gemini/config/plugins
ln -sfn ~/dsh-plugin/agent-hindsight-digest ~/.gemini/config/plugins/agent-hindsight-digest
```

Antigravity 会自动发现该目录下的 `plugin.json` 与根目录 `hooks.json`（`SessionStart` + `Stop`），并与官方全局 `hooks.json` 合并执行。

> 如桌面端插件管理页尚未刷新出新目录，重启或刷新 Antigravity 桌面端即可。

---

## 三、在 DeepSeek Harness (DSH) 中安装

> 如果之前安装过旧版 `dsh-hindsight-digest`，请先移除它（两者使用同一挂载 id `hindsight-digest`，不可同时挂载）。

1. **移除旧插件（如适用）并添加本插件**：
   ```sh
   dsh plugin --profile web remove dsh-hindsight-digest
   # 本地开发模式（推荐直接链接本地仓库）：
   dsh plugin --profile web add link:~/dsh-plugin/agent-hindsight-digest
   # 或从 GitHub 安装：
   # dsh plugin --profile web add github:744855705/agent-hindsight-digest
   ```

2. **在 profile 的 `package.json` 中注册 bundle**：
   打开 `~/.dsh/profiles/<profile>/package.json`（例如 `~/.dsh/profiles/web/package.json`），在 `dsh.profile.bundles` 列表中确保包含 `"agent-hindsight-digest"`（若原来是 `"dsh-hindsight-digest"`，将其替换为 `"agent-hindsight-digest"`）。

3. **重启 DSH**：
   `dsh.profile.bundles` 仅在启动时读取，修改后需重启 DSH 生效。

---

## 四、安装后验证

进入仓库目录执行以下命令：

```sh
cd ~/dsh-plugin/agent-hindsight-digest

# 1. 语法检查与离线验收测试（DSH + Antigravity 全套契约）
npm run check && npm test

# 2. 双端兼容性与白名单状态巡检
node bin/compat.js --cwd ~/your-project-1

# 3. 验证 DSH 配置合成（应能看到 @vectorize-io/hindsight-coding-agents/dsh 与 agent-hindsight-digest）
dsh --profile web --dump-config | grep -i -C 2 hindsight
```

可选：使用真实会话日志离线预览提取结果（不写库、不联网）：

```sh
node bin/selftest.js /path/to/transcript.jsonl
# 或 DSH 日志：
node bin/selftest.js ~/.dsh/sessions/<dir>/session-<id>/session.v4.jsonl.zstd
```

---

## 五、常见问题

- **为什么某个工作区没有上传记忆？**
  检查 `~/.hindsight/coding-agent.json` 中的 `optInOnly` 与 `optInPaths`。运行 `node bin/compat.js --cwd <工作区路径>` 可直接查看 `optedIn=true/false`。
- **把工作区加入白名单后，之前的对话会补传吗？**
  不会。本插件对白名单外或安装前的历史会话只推进游标、不回填。
- **如何确认官方插件没有重复写入？**
  运行 `node bin/compat.js`，确认 `[dsh] official session write-back is off` 与 `[antigravity-cli] official session write-back is off` 均为 `OK`（即 `retainSessions` 解析为 `false`）。
