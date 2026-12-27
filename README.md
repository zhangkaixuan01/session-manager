<div align="center">

<img src="build/icon@512.png" alt="Session Manager Logo" width="128" height="128" />

# Session Manager

**内置分屏终端的 Claude Code、Codex 与 Gemini CLI 本地会话工作台**

内置终端分屏 · 飞书私聊联动 · 内置文档与每日待办 · 三引擎按需自适应 · 同项目自动归组 · 多开注意力雷达 · 三端会话互转 · 正文检索 · 重启自动续接

[![Release](https://img.shields.io/github/v/release/zhangkaixuan01/session-manager)](https://github.com/zhangkaixuan01/session-manager/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
![Download](https://img.shields.io/badge/download-Windows_%26_macOS-blue)

[下载最新版](https://github.com/zhangkaixuan01/session-manager/releases/latest) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/zhangkaixuan01/session-manager/issues)

</div>

## 功能

直接读取本机 **Claude Code**、**Codex** 与 **Google Gemini CLI** 的会话存档，并在内置分屏终端中一站式运行、续接与跨引擎接力多任务对话；自动识别本机已安装的 CLI 与现有历史记录，单修、双修或三修用户均自动呈现零冗余界面。

- 💻 **内置分屏终端与同项目自动归组**：集成原生 PowerShell（Windows）与登录交互式 Shell（macOS），支持向右拆分、向下拆分、拖拽调比（双击均分）、**按住窗格顶栏拖拽互换位置或四边重新停靠重排**（零 PTY 断连）、单窗格临时最大化及单窗格独立 `Ctrl + 滚轮` 字号缩放；同项目终端自动就近并组并用彩色外框清晰标识，终端内 `cd` 切换目录实时同步归组，窗格顶栏同步显示当前 Git 分支
- 📝 **Sublime 风格离线文档栏与每日待办分屏（`Ctrl + Shift + B` / `⌘⇧B`）**：左侧内置上下对半可调分屏（默认 `50% / 50%`，双击分隔条恢复对半）——**上半区为纯粹轻量多标签文件读写器**：无滚动条多行标签支持**按住鼠标跨行拖拽换位**，双击空白处即新建 `untitled` 文件（按 `Ctrl + S` 再决定保存位置，未保存草稿关闭重启原样恢复），每标签独立保留滚动位置与 `Ctrl + Z` 撤销栈，保持原文件 `CRLF / LF` 与 UTF-8 BOM，右侧终端输出中 **`Ctrl + 点击`（macOS `⌘ + 点击`）文件路径**可直接打开并跳至目标行；**下半区为按日期分界的每日待办**：昨日未点击完成的事项自动顺延至今日，已完成项按完成日期归档，保留规则见下文（支持年/月/日三级月历快选与完成圆点标记），带等宽序号，支持**按住上下拖拽自由调整顺序**、**双击多行自适应高度编辑**，以及右键一键将待办内容发送到右侧焦点终端
- 🧩 **三引擎全对称按需自适应**：探测本机安装的 `claude`、`codex`、`gemini` 可执行文件及本地历史存档；仅展示已安装或已有记录的引擎标签、新建入口与转换目标，未安装的 CLI 自动隐身不打扰
- 🔔 **多开并发注意力雷达**：优先读取 CLI 原生状态信号（`OSC 7501` 程序状态、`OSC 9` / `OSC 777` 桌面通知与响铃），结合窗口标题与输出推断，区分待确认、已完成和 CLI 明确报告的失败；「待确认」会一直保留到你真正输入，侧栏行状态、悬浮跳转胶囊（`Alt + U` / `⌥U` 一键直达）与后台任务栏计数高亮实时联动；任务完成或等待确认时弹出**系统通知**，点击即恢复窗口并定位、闪烁对应窗格（可在「新建」下拉菜单中开关）
- 🔄 **工作区与窗口恢复**：内置纳秒级元数据落盘索引缓存与三引擎独立锁并发扫描，复用未发生变化的会话元数据；自动记住上次开启的窗口坐标/最大化状态、分屏布局、各窗格字号、实时目录与任务命名（后台分屏阶梯错峰唤醒不抢焦点），下次打开直接执行 `claude --resume` / `codex resume` / `gemini --resume` 续接会话；已退出的终端按 `Enter` 即可原地重启，误关的窗格按 `Ctrl + Shift + T` / `⌘⇧T` 恢复并续接会话（原相邻布局仍在时还原分屏方向和比例）
- ✏️ **任务命名、双向同步与 `Ctrl+K` 全局直达**：新建终端默认无打扰展示目录名，支持随时点击顶栏或按 `F2` 修改任务名称（已绑定会话自动同步回 Claude / Codex / Gemini 本地记录与数据库）；按 `Ctrl + K` / `⌘ + K` 可直接按自定义任务名、目录、状态或历史对话正文秒跳对应分屏与会话
- 🔁 **Claude Code ⇄ Codex ⇄ Gemini CLI 三端会话互转**：一键将历史会话或当前终端会话转换为任意另一已安装引擎的原生格式，并直接在旁侧分屏启动接力
- 📸 **截图直粘与文件拖入**：在终端内按 `Ctrl+V` / `⌘V` 可将剪贴板截图自动保存为临时 PNG 并以括号粘贴方式填入路径，Claude Code / Codex 会直接识别为图片附件；支持从系统文件管理器直接拖入文件
- 🔍 **正文检索与 Markdown 预览**　搜索标题、目录、ID 或可见消息正文，支持按引擎筛选。单击会话查看预览，可复制当前预览或将完整对话导出到新文件。常用会话可右键置顶。
- 🛡 **智能防误关、安全清理与一键校验升级**：关闭含活跃子进程的终端或退出窗口时自动提示确认，空闲终端零弹窗秒关；删除会话统一移入系统回收站并拦截运行中会话误删；启动静默检测新版本并支持 SHA-256 强制校验的一键应用内升级

支持亮色与暗色全局联动主题。运行中或已在右侧终端打开的会话自动排在最前，其次是你手动置顶的会话，列表定期刷新最新状态。

## 下载安装

当前正式版 **v1.2.2**，基于 Tauri 2 和 Rust，复用系统 WebView。也可在 [Releases](https://github.com/zhangkaixuan01/session-manager/releases/latest) 查看最新正式版。安装后无需另装 Node.js 或 Rust。

| 版本 | 下载 | 使用方式 |
|---|---|---|
| Windows 安装版 | [session-manager-1.2.2-x64.exe](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.2.2/session-manager-1.2.2-x64.exe) | 按向导安装 |
| Windows 便携版 | [session-manager-portable-1.2.2.exe](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.2.2/session-manager-portable-1.2.2.exe) | 双击运行，需要系统已安装 WebView2 |
| macOS (Apple Silicon) | [Session.Manager_1.2.2_aarch64.dmg](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.2.2/Session.Manager_1.2.2_aarch64.dmg) | 打开 DMG，将应用拖入「应用程序」 |

[SHA-256 校验文件](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.2.2/SHA256SUMS.txt) · [全部版本](https://github.com/zhangkaixuan01/session-manager/releases)

Windows 安装程序在缺少 WebView2 时会联网补装。旧版用户安装新版即可直接读取原有会话。

macOS DMG 包含 Apple Silicon（M 系列）架构，使用系统 WKWebView，无需额外运行时；Intel Mac 可从源码构建（见本地开发）。应用为 ad-hoc 签名、未经 Apple 公证，首次打开如被 Gatekeeper 拦截：在「应用程序」中右键点击应用选择「打开」，或在「系统设置 → 隐私与安全性」中点击「仍要打开」。

## 使用

**可选功能 · [飞书联动与配置](docs/feishu.md)**　从「新建」旁的下拉菜单连接企业自建机器人，在单聊里发送 `新建 Claude`、`新建 Codex` 或 `新建 Gemini`。已有会话时发 `##` 看列表，`#2` 切换，`#` 核对当前目标。也可发 `仅发 #2 帮我检查改动`，下一条普通消息仍发给原会话。

手机上可用[底部菜单](docs/feishu.md#可选底部菜单)或直接发同名文字。「会话」切换目标，「待处理」回答问题、查看进度或补发结果，「待办」添加、分派和验收本机待办。普通任务默认直发，用表情和文字反馈。发 `#2 esc` 请求中断。按需开通[图片权限](docs/feishu.md#发送图片)后，可以把单张截图连同问题交给指定会话。未启用飞书时照常使用桌面功能。

1. **浏览与预览**：左侧会话栏按本机可见引擎自动展示 **全部 / Claude / Codex / Gemini** 过滤标签，并支持切换「按项目目录分组 / 最近活跃时间流」。单击会话可展开对话预览（支持 `↑` / `↓` 键连续切换预览）。
2. **恢复与分屏开启**：**双击会话行**（或点击行上的 `▶`）即可在内置终端中恢复该会话；也可以直接**按住会话行拖拽**到右侧终端舞台的上/下/左/右边缘自选方位分屏打开。
3. **新建终端与目录切换**：点击左上角 `+ 新建` 紧邻的目录胶囊可切换默认启动目录；点击 `+ 新建` 打开原生终端，或通过 `▾` 下拉菜单按本机已安装环境直接新建 **Claude Code**（含 `-w` Worktree 隔离模式）、**Codex** 与 **Gemini CLI** 会话。
4. **任务命名与分屏拖拽重排**：点击任意终端窗格顶部的标题（或按 `F2`）即可随时为该窗格任务命名，窄分屏下操作按钮会自动收纳进 `···` 菜单以完整保留任务标题；开启多个分屏时，**按住任意窗格顶栏拖动**至另一窗格中心可原地互换位置，拖至另一窗格上/下/左/右边缘可重新停靠拆分，终端进程与输出全程不断连。
5. **离线文档与每日待办**：点击左侧栏顶部的文档图标（或按 `Ctrl + Shift + B` / `⌘⇧B`）展开上下分屏面板；上半区可双击空白处新建 `untitled` 文件（按 `Ctrl + S` 选择保存位置）、拖拽文件标签换位，或在右侧终端按住 `Ctrl` / `⌘` 点击输出的文件路径直接打开；下半区可随时回车添加今日待办、右侧圆圈点击完成、按住上下拖动调整顺序、双击修改内容，昨日未完成项会自动顺延至今日，右键还可直接将待办发往右侧焦点终端。

### 工作区与会话关联

- 小窗口打开文档时会临时收起会话栏，恢复后保留列表位置。分屏过窄或过矮时，使用顶部的窗格按钮切换，放大窗口即可恢复原布局。最大化当前终端时也会暂时收起两侧面板。
- 打开窗格的「··· → 管理会话关联」查看 ID。自动识别有误时，核对 CLI 中实际运行的会话 ID，选择正确记录并确认，也可解除关联并暂停本次识别。当前进程继续运行。此后的续接和 F2 同步改名都指向新关联的历史。在改名输入框右侧点击「同步历史」可切到「仅窗格」，本次改名只更新本地窗格。处于其他活动窗格的记录无法重复关联。
- 布局无法解析或版本不兼容时，应用会暂停终端启动和布局写入。可选择上一次有效备份（若有）或从空布局开始。继续前会在本机保留损坏快照。旧版本的有效布局可直接使用。
- 首次使用没有会话时，侧栏会显示各引擎的检测结果。扫描失败时可展开查看首条错误，按引擎重试。未检测到 CLI 时，预览可重新检测、导出完整对话或选择「仍尝试启动」。

- 侧栏搜索后用 ↓ 进入第一条会话，↑ 从第一行返回搜索框。空格预览，回车续接。快速面板会保持已选任务，结果更新导致选项消失时需重新选择。
- 终端启动期间暂不能输入。就绪后不会自动发送启动前的按键。

### 常用快捷键

| 功能 | Windows | macOS |
|---|---|---|
| 会话栏逐行移动 / 首尾定位 | `↑` `↓` / `Home` `End` | `↑` `↓` / `Home` `End` |
| 会话行预览 / 续接 | 空格 / 回车 | 空格 / 回车 |
| 全局快速跳转 / 新建面板 | `Ctrl + K` | `⌘ + K` |
| 折叠 / 展开左侧会话栏 | `Ctrl + B` | `⌘ + B` |
| 展开 / 收起左侧文档与待办栏 | `Ctrl + Shift + B` | `⌘ + Shift + B` |
| 在文档栏打开终端输出的文件路径 | `Ctrl + 点击文件路径` | `⌘ + 点击文件路径` |
| 文档栏内新建 / 保存 / 查找 / 关标签 | `Ctrl + N / S / F / W` | `⌘ + N / S / F / W` |
| 向右拆分终端 | `Alt + Shift + D` / `Ctrl + Shift + D` | `⌘ + D` |
| 向下拆分终端 | `Alt + Shift + E` / `Ctrl + Shift + E` | `⌘ + Shift + D` |
| 按方位切换相邻分屏焦点 | `Alt + ← / → / ↑ / ↓` | `⌥ + ← / → / ↑ / ↓` |
| 一键跳转到待确认 / 已完成窗格 | `Alt + U` | `⌥ + U` / `⌘ + Shift + U` |
| 单窗格临时最大化 / 还原 | `Alt + Shift + Z` | `⌘ + Shift + Enter` |
| 单窗格独立缩放终端字号 | `Ctrl + 鼠标滚轮` | `⌘ + 鼠标滚轮` / `Ctrl + 鼠标滚轮` |
| 关闭当前终端窗格 | `Ctrl + Shift + W` | `⌘ + W` |
| 恢复刚关闭的终端窗格 | `Ctrl + Shift + T` | `⌘ + Shift + T` |
| 重命名当前终端窗格任务 | `F2` | `F2` / `⌘ + Shift + R` |
| 终端内查找输出 | `Ctrl + F` | `⌘ + F` |
| 粘贴文本或剪贴板截图（截图在 Claude / Codex 中作为图片附件） | `Ctrl + V` | `⌘ + V` |

### 文档与待办恢复

- 可编辑文档以保存后的 UTF-8 字节数为准，包含 BOM 和换行，最大 2 MiB。超限时保留草稿和原文件，可缩小内容后重试或选择「导出完整副本」。副本只写入新文件，原标签仍保留为未保存。大于 2 MiB 的文件只能预览开头，大于 8 MiB 的文件请使用外部编辑器。
- 混用 LF 与 CRLF 的文档原地保存时尽量保留各行换行符。插入、删除或重排行时部分行尾可能变化，混合换行文档另存到新文件时使用 LF。
- 关窗和升级前会提交正在编辑的待办文字。尚未按回车的新待办只保留输入草稿，重新打开后可继续编辑。
- 首次使用 v0.8.0 或更高版本打开文档栏时，应用会读取旧版缓存，等磁盘快照写入成功后再移除旧缓存。旧版草稿没有原文件版本信息，如果草稿与磁盘内容不同，会提示处理冲突。可以先右键标签选择「另存为…」保留两份内容。
- 原文件读取失败时，普通保存不会改写原路径。文件确实丢失且有可用内容时，可以选择「重新创建」。外部程序修改文件后，可放弃草稿并重载、另存为或明确确认覆盖。
- 关窗或一键升级前会等待草稿和待办写完。如果保存失败，请取消退出，检查磁盘空间和写入权限后重试。强制结束进程仍可能丢失最后的输入。
- 待办读取异常时暂停自动保存，可以复制只读缓存或重试读取。需要手工恢复时，先退出应用并备份现有文件，再检查同目录下的 `todos.json.bak`。待办日期栏的复制按钮可复制全部待办为 JSON。未完成项全部保留，已完成项按总量上限 5,000 条保留较新的记录。

### 检索、导出与清理

- 点击刷新会同时重新检查列表、当前搜索和预览。正文命中会显示片段，打开预览时定位到最后一处正文匹配。用摘要旁的上下按钮在命中位置间切换。若命中超出预览范围，可导出完整对话后查找。
- 正文搜索从两个字符开始，按所选引擎检索，最多显示 120 条正文命中。全部引擎交替取最近更新的会话。搜索和导出使用与预览相同的可见消息规则，Claude 取当前分支。
- 预览最多显示 500 条、1 MiB。JSONL 单条记录上限为 8 MiB，单个会话读取上限为解压后 64 MiB。损坏或超限会有提示。完整 Markdown 导出包含可见对话文本与图片占位符，遇到无法完整读取的记录时停止。导出请选择新文件名。
- 当会话在应用内打开或被识别为运行中时，会阻止清理。外部 CLI 没有提供会话 ID 时可能需要再次确认。请核对所有关联路径后再移入回收站。
- 标题上限为 512 个 UTF-8 字节。Codex 数据库繁忙时会先保存标题索引，提示未同步的库，并在本次运行期间刷新列表时重试。

### 会话互转

在会话右键/`···` 菜单、预览面板或终端窗格菜单中点击 **转为 Claude / Codex / Gemini 打开**（自动列出本机已安装的目标引擎），应用会在本地生成目标 CLI 格式的新会话（标题自动附带 `⟲自Claude`、`⟲自Codex` 或 `⟲自Gemini` 标记），原会话保持不变。默认自动分屏接力。若在等待时切换任务，完成后点击「前往副本」再打开，也可以从历史中找到生成的副本。

新窗格顶部会显示副本和终端进程的状态。展开摘要可查看目标 ID 和转换提示。请在目标 CLI 中核对接力内容。启动失败可重新启动，若已退回 Shell，可在摘要中选择「续接已有副本」。

转换会保留可迁移的文本对话与工具历史，具体限制如下。

- `thinking` / `reasoning` / `thought` 不迁移，图片和其他非文本内容可能无法保留。
- 工具调用作为历史记录保留，不会重新执行；缺失或无法匹配的结果会补齐占位说明并提示。
- 系统提示和环境上下文由目标 CLI 重建；超过 64 MiB 读取上限或单行超过 8 MiB 时会停止转换，不生成不完整副本。
- 源记录损坏时会中止转换，JSONL 错误会指出行号。各 CLI 的内部会话格式可能随版本演进变化；恢复后建议快速核对上下文是否符合预期。

### 检查与一键更新

应用启动后会延迟静默检测是否有新版本（12 小时冷却、离线完全静默，绝不弹出抢焦点的启动弹窗，也不会在后台静默偷装）；发现新版本时仅在侧栏顶栏点亮醒目微胶囊 `↑ vX.Y.Z`（也可随时通过 `+ 新建 ▾` → **检查版本更新** 手动刷新）。

点击更新提示查看更新日志，下载后按发布的 `SHA256SUMS.txt` 验证文件。安装前等待工作区保存，任务正在运行或状态未知时需确认。Windows 安装版使用安装程序更新。自 v0.8.0 发起的 Windows 便携版与 macOS 应用内替换会保留旧副本，等待新界面确认版本。启动明确失败时尝试还原，响应超时且新进程仍运行时保留备份供手动恢复。macOS 应用目录不可写时改为打开 DMG。

## 数据与隐私

会话读取、终端运行与格式转换在本地完成，无内置统计或遥测。默认关闭飞书联动。应用会向 GitHub 官方 Release 检查更新（自动检查每 12 小时至多一次）并按需下载更新。各 CLI 按其自身配置访问模型服务。

主动连接飞书时，应用使用企业自建应用凭证建立长连接，只接受已配对账号的机器人单聊操作。目录、会话标题、任务和状态会发到飞书。跨项目每日待办、回复正文、提问与单次授权请求可分别控制。授权卡可能包含命令、文件路径及拟写入的内容。勾选项目决定飞书可选的窗格，CLI 仍按自身权限访问文件和执行命令。

[发送图片](docs/feishu.md#发送图片)需要额外的消息读取权限，其范围包含群组消息。Session Manager 忽略群聊，只获取本人单聊中所选任务的图片。飞书、CLI 历史和模型服务可能保留消息与附件。请先核对项目的共享范围并遮盖截图中的敏感信息。

凭证默认仅本次使用。勾选「记住配置，启动后自动连接飞书」并完成配对后，应用会将凭证、配对账号和授权范围存入系统凭证库。下次启动会自动连接，也可以在「管理」中暂停或清除。具体范围见[配置说明](docs/feishu.md)。

默认读取位置如下，`~` 表示当前用户目录：

| CLI | 会话目录 | 自定义根目录 |
|---|---|---|
| Claude Code | `~/.claude/projects` | `CLAUDE_CONFIG_DIR` 环境变量 |
| Codex | `~/.codex/sessions`、`~/.codex/archived_sessions` | `CODEX_HOME` 环境变量 |
| Gemini CLI | `~/.gemini/tmp/<project>/chats` | `GEMINI_CLI_HOME` 环境变量 |

WebView 本地存储会保留终端布局、上一份有效布局、恢复时保留的损坏布局、尚未提交的新待办文字和未关闭的转换摘要。这些记录可能包含目录、标题、会话 ID 和提示文字。清理 WebView 存储前请先提交待办并保存所需信息。

文档草稿和工作区保存在 `doc-workspace-v2.json`，待办保存在 `todos.json`，上一份有效待办备份为 `todos.json.bak`。这些文件包含本地明文内容。macOS 默认目录为 `~/Library/Application Support/com.las.session-manager.tauri/`，Windows 为 `%LOCALAPPDATA%\com.las.session-manager.tauri`。

自定义环境变量需在启动应用前设置，并由应用进程继承。原生支持读取 Codex 的 `.jsonl.zst` 压缩存档，以及 Gemini CLI 新版增量 `.jsonl`（含 `$patch` / `$rewindTo` / `$set`）与旧版单文件 `.json` 会话。

重命名会更新本地标题记录（Claude 追加 `custom-title`、Gemini 追加 `$set.summary`、Codex 更新索引与 SQLite 数据库）；转换会新建会话并写入目标 CLI 的索引、数据库或 `projects.json` 目录注册表。Codex 数据库位置支持默认目录、`CODEX_SQLITE_HOME` 和 `config.toml` 的 `sqlite_home`。删除通过系统回收站处理，也会一并移动关联目录、同名压缩存档或迁移前的旧版 `.json` 兄弟文件。

## 常见问题

**没有发现会话或新建菜单未显示某个 CLI？** 应用会自动按本机已安装的 CLI 与现有历史存档自适应显示。如刚在终端安装新 CLI，点击左侧刷新按钮即可自动识别；如使用自定义目录，检查应用是否继承了对应环境变量。

**改名后外部 CLI 还显示旧标题？** 重新打开 CLI 的会话列表即可刷新。若提示 Codex 数据库暂时占用未写入，关闭占用进程后在本应用中刷新列表会自动补写。

**转换后无法恢复？** 先查看界面下方转换提示，确认本机已安装并登录目标 CLI（`claude` / `codex` / `gemini` 在终端 `PATH` 中可直接调用）。若仍失败，请提交 CLI 版本、转换方向和报错信息到 [Issues](https://github.com/zhangkaixuan01/session-manager/issues)。

## 本地开发

技术栈：Tauri 2、Rust、React 19、TypeScript、Tailwind CSS v4、portable-pty、xterm.js v6。需要 Node.js 24、pnpm 10+ 和 Rust stable。

Windows 开发环境需要 Visual Studio C++ Build Tools（桌面 C++ 工作负载与 Windows SDK）和 WebView2；macOS 需要 Xcode Command Line Tools。参见 [Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)。最终用户不需要安装 Rust 或 Node.js。

```bash
git clone https://github.com/zhangkaixuan01/session-manager.git
cd session-manager
pnpm install
pnpm dev
```

| 命令 | 用途 |
|---|---|
| `pnpm typecheck` | 检查界面与构建配置类型 |
| `pnpm build` | 构建原生应用，不生成安装包 |
| `pnpm dist:win` | 构建 Windows NSIS 安装包 |
| `pnpm dist:mac` | 在 Mac 上构建当前架构的 DMG 与 app |
| `pnpm setup:mac:trial` | 首次在本机配置试用版签名，详见[固定签名与飞书自动连接](docs/feishu.md#macos-本地试用版固定签名) |
| `pnpm dist:mac:trial` | 用该签名构建并校验本地试用版，输出到 `src-tauri/target/trials/<时间>/Session Manager Trial.app` |
| `pnpm check:scan` | 只读扫描本机会话 |
| `pnpm test` | 在临时目录测试扫描、落盘索引缓存、改名、互转、更新校验及路径校验 |
| `pnpm test:web` | 构建生产界面并使用本机 Chrome 运行文档、待办、终端、预览、退出和升级回归测试。Tauri 接口使用模拟数据 |
| `pnpm check:rust` | Rust Clippy 静态检查 |
| `pnpm dev:web` | 仅启动界面开发服务器，原生终端功能需 `pnpm dev` |

前端产物在 `dist/web/`，原生程序在 `src-tauri/target/release/`，安装包在其 `bundle/` 目录。常规测试使用临时数据，不修改真实 CLI 会话。飞书联动的模拟回归、可选真实 CLI 测试和跨版本兼容检查见[开发验证清单](docs/feishu-testing.md)。

Windows 回收站恢复测试需要桌面环境，可单独运行 `cargo test --manifest-path src-tauri/Cargo.toml --test sessions recycle_bin_roundtrip -- --ignored`。

## 发布维护

- **版本**：`package.json` 是桌面应用版本来源，`src-tauri/Cargo.toml` 保持相同版本；发布时更新 `CHANGELOG.md` 和 README 下载链接。
- **地址**：更新检查与一键升级校验在 `src-tauri/src/lib.rs` 与 `src-tauri/src/updater.rs`，打包配置在 `src-tauri/tauri.conf.json`，项目元信息在 `package.json` 与 `src-tauri/Cargo.toml`。
- **发布**：通过类型检查、Rust 测试和构建后，创建对应版本的正式 Release，上传 Windows 安装包、便携 EXE、macOS DMG 与 SHA-256 校验文件。更新检查只提示比当前版本更高的正式 Release。
- **Fork**：发布自己的版本前，同步修改以上仓库地址和 README 链接。

## 许可证

[MIT](LICENSE)
