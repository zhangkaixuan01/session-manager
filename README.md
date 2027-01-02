<div align="center">

<img src="build/icon@512.png" width="72" height="72" alt="" />

# Session Manager

**分屏运行 Claude Code、Codex 和 Gemini CLI**

搜一句原话，找回上次的会话，换个 CLI 继续。离开电脑，也能在飞书发任务、收结果。

[**下载安装**](#下载安装) · [会话互转](#会话互转) · [飞书联动](#飞书联动) · [手册](docs/guide.md) · [English](README.en.md)

</div>

![深色工作区。Claude Code 正在修复搜索结果乱序，Codex 的接口测试已完成，Gemini CLI 等待确认文案。另有两个会话折叠在顶部。](docs/images/workspace.png)

<p align="center"><sub>三个窗格，两个折叠标签。按 Alt + U 或 ⌥ U，在待确认和已完成的任务间跳转。图中项目和对话均为示例。</sub></p>

## 下载安装

只用一个 CLI 就能开始。Session Manager 会读取已有的本地会话。要新建或继续对话，请先安装并登录对应的 CLI。账号、额度和权限沿用该 CLI 的设置。

| 下载 [v1.3.9](https://github.com/zhangkaixuan01/session-manager/releases/tag/v1.3.9) | 安装方式 |
| --- | --- |
| [Windows x64 安装版](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.9/session-manager-1.3.9-x64.exe) | 按向导安装，缺少 WebView2 时会联网补装 |
| [Windows x64 便携版](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.9/session-manager-portable-1.3.9.exe) | 已安装 WebView2 的电脑可直接运行 |
| [macOS · Apple Silicon](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.9/Session.Manager_1.3.9_aarch64.dmg) | 打开 DMG，将应用拖入「应用程序」 |

[SHA-256 校验文件](https://github.com/zhangkaixuan01/session-manager/releases/download/v1.3.9/SHA256SUMS.txt) · [更新记录](CHANGELOG.md) · [全部版本](https://github.com/zhangkaixuan01/session-manager/releases)

macOS 版使用 ad-hoc 签名，未经 Apple 公证。首次打开如被拦截，请先核实来源和校验值，再到「系统设置 → 隐私与安全性」查看打开选项。Intel Mac 可[从源码构建](#本地开发)。

**第一次打开**，在左侧搜项目名或一句原话。单击预览，双击继续。还没有历史记录？在顶部选好目录，点「新建」旁的 **▾** 选择 CLI。直接点「新建」会打开普通终端。

## 会话互转

昨天，Claude Code 查出是旧请求覆盖了新搜索结果。今天，你想让 Codex 按这份方案补回归测试。

1. 在侧栏单击原会话，核对项目和修复方案。
2. 在预览顶部点 **转 Codex**，旁边会打开一份 Codex 会话副本。原对话保留。
3. 核对副本中的上下文，直接说「按刚才的方案，补一个请求逆序返回的测试」。

![亮色界面。左边是 Claude Code 的原始对话和「转 Codex」按钮，右边是 Codex 根据同一方案补写的回归测试。](docs/images/handoff.png)

三种 CLI 可以互转。副本保留可迁移的对话和工具记录，转换时不会重新执行工具。思考过程不迁移，图片和部分上下文可能缺失。[查看转换限制](docs/guide.md#会话互转)

**想用同一个 CLI 试两种方案？** 等任务结束，在已关联的终端里右键选「复制当前会话」。后续对话各自保存，未发送的草稿留在原窗格。**两个会话共用项目文件**，改动彼此可见。

## 多个任务同时跑

| 场景 | 操作 |
| --- | --- |
| 并排对照 | 把另一段会话拖到终端边缘分屏。拖动分隔线调整比例，双击分隔线均分 |
| 暂时收起 | 点窗格顶栏的 **−**，任务继续运行。点顶部标签恢复单个窗格。折叠多个时，点列表图标查看，再选一个恢复或点「全部展开」 |
| 切换任务 | 按 `Ctrl + K` / `⌘ K` 搜任务名、目录或对话正文。已连接飞书时也可输入 `#2` 定位窗格 |
| 整理待办 | 按 `Ctrl + Shift + B` / `⌘ ⇧ B` 打开文档与待办。右键待办可将文字填入当前终端，核对后再按回车 |
| 找回误关的窗格 | 按 `Ctrl + Shift + T` / `⌘ ⇧ T`。重启应用时也会恢复布局，并尝试续接已关联的会话 |

[全部快捷键](docs/guide.md#常用快捷键) · [会话关联与恢复](docs/guide.md#工作区与会话关联) · [检索与导出](docs/guide.md#检索导出与清理) · [文档与待办](docs/guide.md#文档与待办恢复)

## 飞书联动

在手机上让 Codex 跑一次接口回归。点「会话」选中 `#2`，发出任务。收到授权卡时先核对目录和命令，结果会回到同一个私聊。电脑上可以继续用另一个窗格。

<p align="center">
  <a href="docs/images/feishu-sessions.png"><img src="docs/images/feishu-sessions.png" width="32%" alt="第一步，在会话列表选中 2 号 Codex 会话，核对绿色标记和空闲状态。" /></a>
  <a href="docs/images/feishu-approval.png"><img src="docs/images/feishu-approval.png" width="32%" alt="第二步，发送测试任务。收到授权卡后，核对项目目录和 pnpm test:api 命令，再决定是否允许一次。" /></a>
  <a href="docs/images/feishu-progress.png"><img src="docs/images/feishu-progress.png" width="32%" alt="第三步，私聊收到 12 项测试通过的结果。点待处理查看其他会话的进度。" /></a>
</p>

<p align="center"><sub>手机操作示意，点图放大。示例使用已开启回复正文和单次授权的 Codex 联动会话。</sub></p>

**[配置飞书机器人](docs/feishu.md#首次配置)**　用企业自建应用与你的账号配对。保持电脑唤醒、联网并运行 Session Manager。机器人把任务转给本机 CLI，无需公网 IP 或额外的模型账号。

| 私聊指令 | 效果 |
| --- | --- |
| `##` 或 `会话` | 列出会话。🟢 表示已选中，看到「空闲」再发任务 |
| `#` | 核对下一条消息会发到哪个会话 |
| `新建 Codex 接口回归` | 选择项目，确认后新建并选中会话 |
| `#2` | 切到 2 号会话，后续普通消息都发给它 |
| `仅发 #2 补一个空查询测试` | 只把这一条发给 2 号，保留原来的聊天目标 |
| `待处理` | 查进度、收结果，处理提问和授权请求 |
| `待办` | 查看、分派和验收每日待办，未完成的事项自动顺延 |
| `#2 esc` | 请求中断 2 号会话的当前任务 |

普通 Codex 和 Gemini 终端需要在电脑上确认操作。要在手机上处理支持的请求，请新建**飞书联动会话**并开启相应授权。

[底部菜单](docs/feishu.md#可选底部菜单) · [发送截图](docs/feishu.md#发送图片) · [各 CLI 支持范围](docs/feishu.md#三种引擎怎样接收任务) · [联动排查](docs/feishu.md#排查)

## 数据与隐私

- **本机**　历史检索、会话转换和终端运行在本地完成。文档草稿和待办以明文保存在本机。应用无内置遥测，会定期向 GitHub 检查更新。各 CLI 按自己的配置访问模型服务。
- **飞书**　默认关闭。启用后只处理已配对账号的机器人单聊。目录、会话标题、任务和状态会发往飞书。回复正文、提问与单次授权、跨项目待办可分别控制。
- **权限**　勾选项目只限制机器人能操作的窗格，CLI 仍按自身权限访问文件。授权卡可能包含命令、路径和拟写入内容。发送图片需额外的消息读取权限，范围包含群组消息。

[数据位置与共享范围](docs/guide.md#数据与隐私) · [草稿恢复](docs/guide.md#保存与恢复) · [常见问题](docs/guide.md#常见问题)

## 本地开发

桌面端基于 Tauri 2、Rust、React、TypeScript 和 xterm.js。开发需要 Node.js 24、pnpm 10、Rust stable 和 [Tauri 平台依赖](https://v2.tauri.app/start/prerequisites/)。使用上面的安装包可跳过这一步。

```bash
git clone https://github.com/zhangkaixuan01/session-manager.git
cd session-manager
pnpm install --frozen-lockfile
pnpm dev
```

[构建与测试](docs/guide.md#本地开发) · [飞书开发验证](docs/feishu-testing.md) · [提交问题](https://github.com/zhangkaixuan01/session-manager/issues) · [MIT 许可证](LICENSE)
