<div align="center">

<img src="./assets/mascot.png" alt="agy-whip-codex mascot" width="148" />

# agy-whip-codex（Codex 监工）

**让发散的 Gemini 给严谨的 Codex 写任务书、抽鞭子验收。**  
面向 **Google Antigravity + OpenAI Codex** 的轻量原生插件。

**简体中文** · [English](./README.en.md)

[![Release](https://img.shields.io/github/v/release/kingrichsound/agy-whip-codex?style=flat-square&color=1d4ed8)](https://github.com/kingrichsound/agy-whip-codex/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2020-339933?style=flat-square)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/Protocol-Official%20codex%20app--server-047857?style=flat-square)](https://openai.com/codex/)
[![License: MIT](https://img.shields.io/badge/License-MIT-047857?style=flat-square)](./LICENSE)

</div>

> [!NOTE]
> **100% AI 生成**：本仓库全部代码、样式、测试与文档均由 Antigravity（Gemini）与 Codex（GPT）在真实对话中协作生成，不含手工编写代码。定位为个人开源小工具，MIT 协议自取魔改。

- **纯官方协议直连**：仅调用本机官方 `codex app-server --stdio`，**不抓包、不碰 Cookie/OAuth、无第三方反代**；任务与黑板仅存本机 `${PLUGIN_DATA}`。
- **零日常打扰**：不挂常驻 `AGENTS.md` 或 `hooks.json`，不提 Codex 时完全隐身；唯一可选外网请求为 6h 缓存的 GitHub 版本检查（设 `CODEX_OVERSEER_DISABLE_UPDATE_CHECK=1` 可关）。

---

## 界面预览

<table>
  <tr>
    <th width="50%">浅色模式 · 任务监控与彩色 Git Diff</th>
    <th width="50%">深色模式 · 多轮 Markdown 验收回复</th>
  </tr>
  <tr>
    <td align="center" valign="top">
      <img src="./assets/sidebar-preview.png" alt="浅色模式：剩余额度条、并行任务、工作区指示器与彩色 Git Diff" width="100%" />
    </td>
    <td align="center" valign="top">
      <img src="./assets/preview-dark-markdown.png" alt="深色模式：多轮 Markdown 验收回复与龙语开关" width="100%" />
    </td>
  </tr>
</table>

<div align="center">
  <p><strong>会话级「协作黑板」· 置顶契约与多 Agent 异步留言</strong></p>
  <img src="./assets/preview-board.png" alt="协作黑板：置顶契约与多 Agent 异步留言" width="480" />
</div>

---

## 核心特性

- **抗热重载独立 Runner**：每轮任务由 Double-Fork 独立进程执行，触发宿主重载不误杀在途任务，平时 0 常驻守护进程。
- **剩余额度 & 静默更新**：顶栏下方微条原生读取 5h / 周剩余额度（API Key 自动静默降级）；按严格 SemVer 静默检查 GitHub 新版。
- **速度档位动态适配**：支持按所选模型自动拉取可用 `service_tier`（跟随配置 / 标准 / `Fast` / `Ultrafast`），侧边栏可设默认值，单次派活与抽鞭子也可临时覆写。
- **工作区指示器 & 彩色 Diff**：卡片并排展示沙箱权限与工作区/Worktree 状态，详情一键复制路径；Diff 文件胶囊点击直开 Antigravity。
- **多轮 Markdown & 一键抽鞭子**：共享 `原文 / MD` 切换（`marked` + `DOMPurify`），保留最近 20 轮回复与派活指令，可顺着原线程打回返工。
- **并行 Worktree & 协作黑板**：支持多角色 detached Git worktree 并行施工、会话隔离黑板置顶契约与 `fs.watch` 事件唤醒。
- **单向「龙语」彩蛋（L0–L3）**：底部可选开关，默认 `L0` 关闭；开启后仅作用于发给 Codex 的指令与黑板，不污染聊天与代码。

---

## 快速安装

**前置要求**：Google Antigravity · Node.js ≥ 20 · 已登录的官方 Codex CLI / Desktop（可用 `CODEX_BINARY_PATH` 指定）· Git

### 方式一：直接让 Gemini（Antigravity）帮你装（推荐）

直接在 Antigravity 对话框发一句即可：

> 「帮我安装一下这个 Antigravity 插件：https://github.com/kingrichsound/agy-whip-codex （优先下载最新 Release 解压到 `~/.gemini/config/plugins/agy-whip-codex`，拉不到就 git clone 后 `npm ci && npm run build:ui`）」

### 方式二：下载 Release 开箱即用包（免构建）

前往 [GitHub Releases](https://github.com/kingrichsound/agy-whip-codex/releases/latest) 下载压缩包，直接解压到 `~/.gemini/config/plugins/`（解压后为 `.../plugins/agy-whip-codex/plugin.json`）：

- **Windows**：下载 `agy-whip-codex-v*.zip`，解压到 `%USERPROFILE%\.gemini\config\plugins\`
- **macOS / Linux**：
  ```bash
  mkdir -p "$HOME/.gemini/config/plugins" && tar -xzf agy-whip-codex-v*.tar.gz -C "$HOME/.gemini/config/plugins"
  ```

### 方式三：Git 源码构建

```powershell
# Windows (PowerShell)
$p = Join-Path $HOME '.gemini\config\plugins\agy-whip-codex'
git clone https://github.com/kingrichsound/agy-whip-codex.git "$p"; Set-Location "$p"; npm.cmd ci --no-audit --no-fund; npm.cmd run build:ui
```

```bash
# macOS / Linux
p="$HOME/.gemini/config/plugins/agy-whip-codex"
git clone https://github.com/kingrichsound/agy-whip-codex.git "$p" && cd "$p" && npm ci --no-audit --no-fund && npm run build:ui
```

无需重启，在 **Customizations** 开启或在右侧辅助栏点击 **`+` → Codex 监工** 即可使用。

---

## 可选任务调度

默认使用 **Manual**，沿用侧边栏设置。派活时可在提示词中指定 **Eco**（节省额度）、**Balanced**（按难度分配）或 **Throughput**（优先缩短交付时间、保留 Gemini 上下文）。选择仅适用于本次任务及其回鞭，速度档位仍由用户单独指定。

> 用 Throughput 调度 Codex，排查导出失败的原因，修复后跑回归测试。

详见[任务分工与返工规则](skills/codex-overseer/references/task-routing.md)。

## 常用口令

平时正常聊天零打扰，需要 Codex 时直接自然语言点名（或 `/codex-overseer`）：

- 「让 codex 实现 xxx，完成后你审一下 git diff 并跑测试验收」
- 「让 codex 只读 review 一下刚才的改动，找潜在 bug 和并发边界」
- 「用 `xhigh` 强度（或 `ultrafast` 档位）让 codex 排查这个问题」
- 「开 worktree 并行派两个 codex 做前后端，先在黑板置顶接口契约」

> **小提示**：手动点 `+` 重开侧边栏时 Antigravity 不会自动透传会话 ID，通过顶部会话下拉框点选或派发一次任务即可自动绑定。

---

<details>
<summary>展开查看项目结构</summary>

```text
./
├── plugin.json / mcp_config.json / package.json / THIRD_PARTY_NOTICES.md
├── assets/                   # 图标、吉祥物与界面预览图
├── src/
│   ├── server.mjs            # 热重载安全 MCP Proxy 与侧边栏接口
│   ├── job-store.mjs         # 原子锁、任务/设置/模型/额度持久化
│   ├── codex-runtime.mjs     # 官方 codex app-server 客户端、AppX 探测与 Worktree
│   ├── rate-limits.mjs       # 剩余额度归一化与隐私过滤
│   ├── workspace.mjs         # 跨平台工作区五态与路径缩写
│   ├── update-check.mjs      # SemVer 2.0.0 与 GitHub Releases 静默检查
│   ├── board-store.mjs       # 会话级并发安全黑板
│   ├── dragon-speak.mjs      # 单向龙语（L0–L3）裁剪与去重
│   └── ui/                   # index.html / app.ts / diff.ts / markdown.ts / html.ts
├── scripts/                  # job-runner.mjs / build-ui.mjs / board-mcp.mjs / wait-job.mjs
└── skills/codex-overseer/    # 按需加载的 SKILL.md 与龙语参考语料
```

</details>

## 致谢与 License

- 龙语规则与语料改编自 [gpt-dragon-speak](https://github.com/2909603024qwj-spec/gpt-dragon-speak)（MIT）；UI 构建期使用 [marked](https://github.com/markedjs/marked) 与 [DOMPurify](https://github.com/cure53/DOMPurify)（详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）。
- 基于 [MIT License](./LICENSE) 开源。
