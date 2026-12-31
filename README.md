<div align="center">

<img src="build/icon@512.png" width="80" height="80" alt="" />

# Session Manager

**把 Claude Code、Codex 和 Gemini CLI 放进同一个分屏工作台**

找到上次的对话，换个 CLI 接着写。离开电脑，也能在飞书里发任务、收结果。

[![最新版本](https://img.shields.io/github/v/release/zhangkaixuan01/session-manager?label=Release&color=2563eb)](https://github.com/zhangkaixuan01/session-manager/releases/latest) [![MIT](https://img.shields.io/badge/License-MIT-16835d)](LICENSE)

[**下载 Windows / macOS 版**](#下载安装) · [飞书联动](#飞书联动) · [使用手册](docs/guide.md) · [English](README.en.md)

</div>

![Session Manager 深色界面。左侧按项目归组，右侧 Claude Code 正在修改搜索逻辑，Codex 已完成接口测试，Gemini CLI 等待确认。](docs/images/workspace.png)

<p align="center"><sub>示例工作区 · 按 Alt + U 或 ⌥ U 跳到等你确认的窗格。</sub></p>

## 下载安装

**只用一个 CLI 也能上手。** Session Manager 会读取已有的本地会话。要新建或继续对话，请在电脑上安装并登录对应的 CLI，沿用它的账号、额度和权限。

| 平台 | [v1.3.6](https://github.com/zhangkaixuan01/session-manager/releases/tag/v1.3.6) | 安装方式 |
| --- | --- | --- |
| Windows x64 | [下载安装版](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.6/session-manager-1.3.6-x64.exe) | 按向导安装，缺少 WebView2 时会联网补装 |
| Windows x64 | [下载便携版](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.6/session-manager-portable-1.3.6.exe) | 直接运行，需要系统已安装 WebView2 |
| macOS · Apple Silicon | [下载 DMG](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.6/Session.Manager_1.3.6_aarch64.dmg) | 打开镜像，将应用拖入「应用程序」 |

应用本身无需另装 Node.js 或 Rust。macOS 包使用 ad-hoc 签名，未经 Apple 公证。首次打开如被拦截，请先核实下载来源和校验值，再到「系统设置 → 隐私与安全性」查看打开选项。Intel Mac 可[从源码构建](#本地开发)。

[SHA-256 校验文件](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.6/SHA256SUMS.txt) · [更新记录](CHANGELOG.md) · [全部版本](https://github.com/zhangkaixuan01/session-manager/releases)

## 使用

**第一次打开，试试找回昨天的一段对话。** 在左侧搜索框输入项目名，或一句你还记得的原话。找到会话后，单击预览，双击继续。想同时对照两段对话，把另一条记录拖到终端边缘即可分屏。

### 换个 CLI 接着做

比如你在 Claude Code 里查清了搜索结果乱序的原因，想让 Codex 按刚才讨论的方案补测试。

1. 在侧栏选中这段对话，核对项目和最后几条消息。
2. 在预览顶部点 **转 Codex**。应用在本地创建一份 Codex 会话副本，在旁边的分屏打开，原会话保持不变。
3. 核对副本后，直接说「按刚才的方案补一个请求逆序返回的测试」。

三种 CLI 之间可以互转。副本会保留可迁移的对话与工具记录，转换时不会重新执行工具。思考过程不迁移，图片和部分上下文可能缺失。[查看转换限制](docs/guide.md#会话互转)

<details>
<summary>查看浅色界面中的对话预览和转换按钮</summary>

<p align="center"><img src="docs/images/handoff.png" width="600" alt="示例对话预览。顶部可定位到原终端，或转为 Codex、Gemini 会话。" /></p>

</details>

### 多个任务同时跑

| 想做什么 | 直接这样做 |
| --- | --- |
| 从新项目开始 | 在顶部工具栏选好目录，点「新建」旁的 ▾ 选择 CLI。点「新建」本身会打开普通终端 |
| 跳到另一个项目 | 按 `Ctrl + K` / `⌘ K`，输入任务名、目录或对话关键词 |
| 找到需要你回答的任务 | 看侧栏的「待确认」「已完成」标记，按 `Alt + U` / `⌥ U` 循环跳转 |
| 从同一段对话试两种方案 | 在终端里右键选「复制当前会话」。新旧会话各自保存后续对话，共用同一目录的文件 |
| 腾出分屏空间 | 点窗格顶栏的「−」收起终端，任务继续运行。点顶部标签恢复单个窗格，点标签右侧的列表图标查看所有折叠会话 |
| 把待办交给当前终端 | 按 `Ctrl + Shift + B` / `⌘ ⇧ B` 打开文档与每日待办，右键待办，核对窗格名后填入终端。未完成的事项自动顺延 |
| 找回刚关掉的窗格 | 按 `Ctrl + Shift + T` / `⌘ ⇧ T`。重启应用也会恢复布局，尝试续接已关联的会话 |

[完整快捷键](docs/guide.md#常用快捷键) · [会话关联与恢复](docs/guide.md#工作区与会话关联) · [检索与导出](docs/guide.md#检索导出与清理)

## 飞书联动

电脑留在工位，手机上也能接着处理任务。用企业自建机器人和本人账号配对，电脑保持唤醒、联网并运行 Session Manager 即可。机器人负责转发，任务由电脑上的 CLI 执行。无需公网 IP，也不用给机器人单独配模型。

**试试在手机上让 Codex 跑一次接口回归。** 点「会话」选中 `#2 接口回归`，核对 🟢 标记和「空闲」状态后发任务。如果收到授权卡，先核对目录和命令，再决定是否允许。结果会回到私聊，也可以点「待处理」回看。

<p align="center">
  <a href="docs/images/feishu-sessions.png"><img src="docs/images/feishu-sessions.png" width="266" alt="第一步，点底部的会话。选中 2 号 Codex 会话后，它会排到列表顶部并高亮。" /></a>
  <a href="docs/images/feishu-approval.png"><img src="docs/images/feishu-approval.png" width="266" alt="第二步，发送「补一个空查询测试，跑一遍接口回归」。Codex 请求运行 pnpm test:api 时，可允许一次、拒绝或取消本轮。" /></a>
  <a href="docs/images/feishu-progress.png"><img src="docs/images/feishu-progress.png" width="266" alt="第三步，私聊收到测试结果。点待处理可以看到 1 号会话仍在运行，2 号会话已经回复。" /></a>
</p>

<p align="center"><sub>手机操作示意 · 使用虚构项目和对话，点图可放大。示例中的 Codex 联动会话已开启回复正文和单次授权。</sub></p>

| 在机器人私聊里发送 | 会发生什么 |
| --- | --- |
| `##` 或 `会话` | 列出授权范围内的会话，🟢 标出当前目标 |
| `新建 Codex 接口回归` | 选择项目，确认新建并选中会话 |
| `#2` | 切到 2 号会话，后续普通消息都发给它。发 `#` 可核对目标 |
| `仅发 #2 补一个空查询测试` | 只把这条任务发给 2 号，下一条仍发给原会话 |
| `待处理` | 看进度、收结果，处理受支持的提问和单次授权 |
| `#2 esc` | 请求中断 2 号会话当前任务 |
| `待办` | 查看、分派和验收桌面上的每日待办 |

飞书联动默认关闭。配对后可按需开放回复正文、提问、授权与待办。普通 Codex 和 Gemini 终端需要在电脑上确认操作，想在手机上处理这类请求，请新建**飞书联动会话**，支持范围因 CLI 而异。

[配置机器人](docs/feishu.md#首次配置) · [设置底部菜单](docs/feishu.md#可选底部菜单) · [发送截图](docs/feishu.md#发送图片) · [各 CLI 的支持范围](docs/feishu.md#三种引擎怎样接收任务)

## 数据与隐私

历史检索、会话转换和终端运行都在本机完成。应用无内置遥测，会定期向 GitHub 检查更新。各 CLI 按自己的配置访问模型服务。文档草稿和待办以明文保存在本机。

开启飞书后，目录、会话标题、任务和状态会发往飞书。授权卡可能包含命令、路径和拟写入内容。**选择项目只限制飞书能操作哪些窗格**，CLI 仍按自身权限访问文件。发送图片需额外的消息读取权限，范围包含群组消息。应用只处理已配对账号的机器人单聊。

[数据位置与共享范围](docs/guide.md#数据与隐私) · [草稿与待办恢复](docs/guide.md#文档与待办恢复) · [常见问题](docs/guide.md#常见问题)

## 本地开发

桌面端基于 Tauri 2、Rust、React、TypeScript 和 xterm.js。准备 Node.js 24、pnpm 10、Rust stable 和[各平台构建依赖](https://v2.tauri.app/start/prerequisites/)后运行下面的命令。

```bash
git clone https://github.com/zhangkaixuan01/session-manager.git
cd session-manager
pnpm install --frozen-lockfile
pnpm dev
```

[构建、测试与发布](docs/guide.md#本地开发) · [飞书开发验证](docs/feishu-testing.md) · [提交问题](https://github.com/zhangkaixuan01/session-manager/issues) · [MIT 许可证](LICENSE)
