<div align="center">

<img src="build/icon@512.png" width="72" height="72" alt="" />

# Session Manager

**Run Claude Code, Codex and Gemini CLI side by side**

Search local history, switch CLIs mid-conversation and follow tasks from your phone.

[**Download**](#download) · [Switch CLIs](#switch-clis) · [Feishu](#feishu) · [中文](README.md)

</div>

![Claude Code is fixing a search bug, Codex has finished its tests and Gemini CLI is waiting for approval. Two more sessions are collapsed into tabs.](docs/images/workspace.png)

<p align="center"><sub>Press Alt + U or ⌥ U to cycle through tasks that need attention or have finished. The desktop UI is in Chinese. All projects and conversations shown here are fictional.</sub></p>

## Download

One CLI is enough to get started. Session Manager reads your existing local histories. To start or resume a conversation, install and sign in to the corresponding CLI. Each CLI uses its own account, permissions and usage limits.

| Download [v1.3.7](https://github.com/zhangkaixuan01/session-manager/releases/tag/v1.3.7) | Installation |
| --- | --- |
| [Windows x64 installer](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.7/session-manager-1.3.7-x64.exe) | The installer downloads WebView2 if needed. |
| [Windows x64 portable](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.7/session-manager-portable-1.3.7.exe) | Run directly with WebView2 installed. |
| [macOS · Apple Silicon](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.7/Session.Manager_1.3.7_aarch64.dmg) | Open the disk image and drag the app to Applications. |

[SHA-256 checksums](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.7/SHA256SUMS.txt) · [Changelog](CHANGELOG.md) · [All releases](https://github.com/zhangkaixuan01/session-manager/releases)

The macOS app is ad-hoc signed and has not been notarized by Apple. If macOS blocks it, verify the source and checksum before reviewing the options in System Settings → Privacy & Security. On Intel Macs, [build from source](#build-from-source).

**On first launch**, search the sidebar for a project or phrase. Click a conversation to preview it, or double-click to resume. To start fresh, choose a directory in the toolbar and use **▾** next to **新建** (New) to pick a CLI. Clicking **新建** itself opens a shell.

## Switch CLIs

Yesterday, Claude Code traced a search bug to two requests finishing out of order. Today, you want Codex to write the regression test.

1. Click the Claude Code conversation in the sidebar. Check the project and the proposed fix.
2. Click **转 Codex** in the preview. A new Codex session opens in an adjacent pane. The original stays intact.
3. Check the copied context, then ask Codex, “Can you use that plan to test what happens when the responses arrive in reverse order?”

![The light theme shows the original Claude Code discussion on the left and a separate Codex session with the regression test on the right.](docs/images/handoff.png)

You can switch between any two of the three CLIs. Conversion copies supported messages and tool history without running tools again. It excludes private reasoning and may omit images or other context. [Conversion details in Chinese](docs/guide.md#会话互转)

**Want to try a second approach in the same CLI?** When the task finishes, right-click a terminal linked to its history and choose **复制当前会话** (Duplicate current session). The sessions keep separate histories and **share the same project files**. Unsent input stays in the original pane.

## Work across panes

| Task | How |
| --- | --- |
| Compare conversations | Drag a session to a terminal edge to split the view. Drag the divider to resize, or double-click it to split evenly. |
| Make room | Click **−** to collapse a pane while its process keeps running. Click its tab to restore it. With multiple tabs, open the list to choose one or select **全部展开** (Expand all). |
| Find a task | Press `Ctrl + K` or `⌘ K` to search titles, directories and messages. If Feishu is connected, enter a number like `#2` to focus that pane. |
| Work through a checklist | Open notes and daily tasks with `Ctrl + Shift + B` or `⌘ ⇧ B`. Right-click a task to insert it into the focused terminal. Review the text before pressing Enter. |
| Reopen a closed pane | Press `Ctrl + Shift + T` or `⌘ ⇧ T`. After a restart, the app restores your layout and tries to resume linked sessions. |

[Keyboard shortcuts](docs/guide.md#常用快捷键) · [Session recovery](docs/guide.md#工作区与会话关联) · [Search and export](docs/guide.md#检索导出与清理) · [Notes and tasks](docs/guide.md#文档与待办恢复) (Chinese)

## Feishu

Start a test run from your phone, review a command and get the results in the same private chat. You can keep working in another pane on your computer.

<p align="center">
  <a href="docs/images/feishu-sessions.png"><img src="docs/images/feishu-sessions.png" width="32%" alt="Step 1. Select Codex session 2. Check the green selection marker and idle status." /></a>
  <a href="docs/images/feishu-approval.png"><img src="docs/images/feishu-approval.png" width="32%" alt="Step 2. Ask for a regression test. Review the directory and pnpm test:api command before granting one-time approval." /></a>
  <a href="docs/images/feishu-progress.png"><img src="docs/images/feishu-progress.png" width="32%" alt="Step 3. Read the results of 12 passing tests and check the progress of other sessions." /></a>
</p>

<p align="center"><sub>Tap a mobile mockup to enlarge it. This linked Codex session has reply sharing and one-time approvals enabled.</sub></p>

[Set up a Feishu bot](docs/feishu.md#首次配置) in your own enterprise app and pair it with your account. Keep your computer awake, online and running Session Manager. The bot routes tasks to your local CLI. It needs no public IP or separate model account.

| Chat command | Result |
| --- | --- |
| `##` or `会话` | List sessions. 🟢 marks the selection. Wait for **空闲** (Idle) before sending a task. |
| `#` | Check which session will receive your next message. |
| `新建 Codex API tests` | Choose a project and confirm to create and select a Codex session. |
| `#2` | Switch to session 2 for subsequent messages. |
| `仅发 #2 Test empty queries` | Send just this task to session 2 and keep the previous selection. |
| `待处理` | Check progress, read results and respond to questions or approval requests. |
| `待办` | Assign and review daily tasks. Unfinished items roll over to the next day. |
| `#2 esc` | Request an interruption in session 2. |

Standard Codex and Gemini terminals require local confirmation. To handle supported requests on your phone, create a Feishu-linked session and enable the relevant permissions.

[Bot menus](docs/feishu.md#可选底部菜单) · [Send screenshots](docs/feishu.md#发送图片) · [CLI support](docs/feishu.md#三种引擎怎样接收任务) · [Troubleshooting](docs/feishu.md#排查) (Chinese)

## Data and privacy

- Search, conversion and terminals run locally. Drafts and daily tasks are stored in plain text. Session Manager has no built-in telemetry and periodically checks GitHub for updates. Each CLI contacts its configured model service.
- Feishu is off by default. When enabled, the bot accepts commands only in private chat with the paired account. It shares directory names, session titles, tasks and status. You can separately enable replies, questions and approvals, and cross-project tasks.
- Project selection limits which panes the bot can target. The CLI retains its own file and command permissions. Approval cards may include commands, paths and proposed file contents. Sending images requires additional message access that also covers group messages.

## Build from source

Session Manager uses Tauri 2, Rust, React, TypeScript and xterm.js. For development, install Node.js 24, pnpm 10, stable Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/zhangkaixuan01/session-manager.git
cd session-manager
pnpm install --frozen-lockfile
pnpm dev
```

Run `pnpm typecheck`, `pnpm test:web`, `pnpm test` and `pnpm check:rust` for local checks.

[Full manual in Chinese](docs/guide.md) · [Report an issue](https://github.com/zhangkaixuan01/session-manager/issues) · [MIT license](LICENSE)
