<div align="center">

<img src="build/icon@512.png" width="80" height="80" alt="" />

# Session Manager

**Run Claude Code, Codex and Gemini CLI side by side.**

Find an old conversation by a phrase, pick it up in another CLI, or follow a task from Feishu.

[**Download for Windows or macOS**](https://github.com/zhangkaixuan01/session-manager/releases/latest) · [中文](README.md) · [Report an issue](https://github.com/zhangkaixuan01/session-manager/issues) · [MIT](LICENSE)

</div>

![Three terminal panes grouped by project. Claude Code is editing search logic, Codex has finished its tests and Gemini CLI is waiting for a decision.](docs/images/workspace.png)

*The screenshot shows the Chinese desktop interface with sample projects and conversations.*

## Get started

Install and sign in to any of the supported CLIs. Session Manager reads existing local histories and uses each CLI's own account, permissions and usage limits.

Choose a file from the [latest release](https://github.com/zhangkaixuan01/session-manager/releases/latest). Each release includes a `SHA256SUMS.txt` file for verification.

- **Windows x64** — Run the installer or choose the portable executable if WebView2 is already installed.
- **macOS on Apple Silicon** — Open the DMG and drag the app into Applications. The app is ad-hoc signed and has not been notarized by Apple.

## Pick up where you left off

1. **Find a conversation.** Search the sidebar for a project, title or phrase. Click a result to preview the conversation. Double-click to resume it, or drag it to the edge of a terminal to open a split.
2. **Change CLIs.** To take a plan from Claude Code into Codex, select **转 Codex** in the preview. Session Manager creates a local copy for Codex and keeps the original. It carries over supported messages and tool history without re-running tools. Private reasoning is excluded. Images and some context may be missing.
3. **Follow parallel tasks.** Press `Alt + U` on Windows or `⌥ U` on macOS to jump to a pane that needs attention. Press `Ctrl + K` or `⌘ K` to switch tasks.
4. **Keep a checklist.** Open the notes and daily tasks panel with `Ctrl + Shift + B` or `⌘ ⇧ B`. Right-click a task to send it to the focused terminal. Unfinished items roll over to the next day.

## Optional Feishu integration

Pair your own enterprise app's bot with your account. Keep your computer awake, online and running Session Manager. In a private chat, send `##` to list sessions, `#2` to select session 2 or `#` to check the current target. Send `#2 esc` to request an interruption.

The bot routes work to the local CLI. Depending on the CLI and launch mode you can send screenshots, receive replies and answer approval requests. Standard Codex and Gemini terminals require local confirmation. See the [Feishu setup guide in Chinese](docs/feishu.md#首次配置).

## Data and privacy

Search and conversion run locally. The app has no built-in telemetry and periodically checks GitHub for updates. CLI tools contact their configured model services. Local document drafts and daily tasks are stored in plain text.

Feishu is off by default. Enabling it shares directory names, session titles, tasks and status with Feishu. Additional options control replies, questions, approvals and daily tasks. Project selection limits which terminals the bot can target. Each CLI still has its own file and command permissions.

## Build from source

Install Node.js 24, pnpm 10, stable Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform.

```bash
git clone https://github.com/zhangkaixuan01/session-manager.git
cd session-manager
pnpm install --frozen-lockfile
pnpm dev
```

Run `pnpm typecheck`, `pnpm test:web`, `pnpm test` and `pnpm check:rust` for local checks. The [full manual](docs/guide.md) and [release notes](CHANGELOG.md) are in Chinese.
