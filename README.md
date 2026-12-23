<h1 align="center">
  <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/latest">
    <img src="assets/readme/cover.svg" width="100%" alt="BossClaw · 本地 AI 求职助手">
  </a>
</h1>

<div align="center">

**[下载](#下载安装)** · [快速开始](#快速开始) · [投递指南](#投递与跟进) · [MCP](#接入外部-agent) · [开发](#本地开发)

</div>

**BossClaw** 是一款本地 AI 求职助手。在同一窗口筛选 BOSS 直聘、猎聘、智联招聘和前程无忧的岗位，对照简历查看匹配依据，修改招呼语，跟踪面试和 Offer。登录和投递使用内置浏览器。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/job-dark.png">
  <img src="assets/readme/job-light.png" width="100%" alt="任务进度中的前端岗位卡，使用虚构示例数据。匹配分 92，优势包括 React、TypeScript 和组件库开发，简历未体现自动化测试经验，仍待人工确认。">
</picture>

**匹配 92 分，还有一项值得确认。** 这个示例里，简历写了 React 组件库开发，却没提到自动化测试。做过的话，可以补上测试范围和结果。没做过，可以先问招聘方这项工作占多大比重。

## 下载安装

[v2.6.5 安装包](https://github.com/YanQuan-dozzy/Boss-Claw/releases/tag/v2.6.5) · **[最新版本](https://github.com/YanQuan-dozzy/Boss-Claw/releases/latest)** · [历史版本](https://github.com/YanQuan-dozzy/Boss-Claw/releases)

<!-- GitHub 按内容计算表宽。第二列提供首选宽度，第一列占一半，整表随正文收窄。 -->
<table width="100%">
  <thead>
    <tr>
      <th scope="col" width="50%" align="center">系统与架构</th>
      <th scope="col" width="1024" align="center">选择安装包</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><strong>Windows</strong> · x64</td>
      <td align="center">
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-x64.exe">安装版</a> ·
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-portable.exe">便携版</a>
      </td>
    </tr>
    <tr>
      <td align="center"><strong>macOS</strong> · Apple 芯片</td>
      <td align="center">
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-arm64.dmg">DMG</a> ·
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-arm64.zip">ZIP</a>
      </td>
    </tr>
    <tr>
      <td align="center"><strong>macOS</strong> · Intel</td>
      <td align="center">
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-x64.dmg">DMG</a> ·
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-x64.zip">ZIP</a>
      </td>
    </tr>
    <tr>
      <td align="center"><strong>Linux</strong> · x86_64</td>
      <td align="center">
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-x86_64.AppImage">AppImage</a> ·
        <a href="https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-amd64.deb">DEB</a>
      </td>
    </tr>
  </tbody>
</table>

<details>
<summary><strong>安装提示与版本更新</strong></summary>

- **Windows 10 / 11** 推荐安装版，可选择安装目录并创建快捷方式。便携版下载后直接运行。
- **macOS** 安装包采用临时签名，未经 Apple 公证。首次打开可能出现系统提示，请先确认文件来源。需要自行构建时，下载 [macOS 源码包](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.5/BossClaw-2.6.5-mac.tar.gz)，解压后在包含 `build-mac.sh` 的目录执行 `./build-mac.sh`。
- **Linux** 使用 AppImage 时，在下载目录执行 `chmod +x BossClaw-2.6.5-x86_64.AppImage`，再运行该文件。Debian 或 Ubuntu 用户可执行 `sudo apt install ./BossClaw-2.6.5-amd64.deb`。
- **更新** 可在「设置 → 版本与更新」手动检查。应用每天最多自动检查一次，发现新版本时提供下载入口，不会自动替换程序。
- **[v2.6.5 更新内容](https://github.com/YanQuan-dozzy/Boss-Claw/releases/tag/v2.6.5)** 包括工作台组合筛选与批量操作、失败诊断、投后跟进和 Offer 对比。更多细节见[变更记录](desktop-app/README.md#变更记录)。

</details>

## 快速开始

首次使用时，建议保留默认的**人工确认**模式，只选一个你确实想投的岗位。

1. 在**设置**里选择「招聘平台」，启用常用平台，再到「求职偏好」填写条件。如需 AI 分析，在「AI / LLM 配置」选择模型、填写 API Key 并测试连接。使用前请了解[哪些信息会发给模型](#数据与隐私)。
2. 在**简历中心**导入 PDF、DOCX、DOC、Markdown 或 TXT。检查解析出的原文，再生成职业画像，纠正技能、年限和学历等信息。
3. 在**投递方向**勾选目标职位，调整搜索词和优先级，点击「确认方向」。
4. 在**工作台**登录招聘平台，打开岗位详情页，点「加入任务」。查看匹配依据，核对公司、沟通对象、招呼语和附件。
5. 想先看看效果，可以停在**待确认**。准备好后，点「确认沟通」加入队列。检查队列中只有目标岗位，再点「开始投递」。

> [!IMPORTANT]
> **启动投递会真实联系招聘方或提交简历。** 如果投递引擎已经在运行，新确认的岗位会直接排队执行。工作台首次投递成功后会暂停，请到平台核对收件人、已发消息或投递回执，再决定是否继续。

<details>
<summary><strong>没有 API Key 也能用吗？</strong></summary>

可以先在本地解析简历、筛选和管理岗位。没有 API Key 且没有在线 Agent 时，画像、评分与招呼语等功能会使用本地规则，界面会标明评分来源。

应用预设 OpenAI、DeepSeek、通义千问、智谱 GLM、硅基流动、火山方舟，也支持自定义 OpenAI 兼容端点。可以保存多套配置，在工作台切换。部分生成任务支持[外部 Agent 代答](#接入外部-agent)，[模拟面试](#模拟面试)需要 API Key。

</details>

## 投递与跟进

### 先筛选，再看匹配依据

- **筛选岗位**　在工作台点击「搜索采集」。按城市、公司、岗位性质、招聘方活跃度等条件做本地过滤，这一步不消耗模型额度。工作台支持多关键词搜索、组合筛选、排序、星标和批量操作。
- **查看依据**　打开岗位卡查看「推荐、匹配、谨慎、不推荐」四档判断、对应的简历证据和缺口。学历不匹配会在卡片上提醒。企业工商信息与背调线索可供核实，不参与投递评分。
- **调整材料**　在「简历体检」中对照职位描述（JD）查缺口，或用「定制简历」重新组织项目经历、生成求职信并导出简历 PDF。发送前逐项核对原文，尤其是结果数字、职责范围和时间。

### 哪些操作会发送消息

| 操作 | 应用会做什么 |
| --- | --- |
| **人工确认（半自动）** | 由你决定哪些岗位进入投递队列。引擎启动后，依次处理已确认的岗位。 |
| **全自动投递** | 符合条件的岗位可以自动入队并投递。可在「设置 → 常规与外观」切换执行模式。 |
| **自动沟通** | 按平台优先级批量处理岗位。启用 BOSS 的「AI 跟聊监听」后，收到 HR 新消息时还会自动回复。 |
| **投后跟进** | 「待跟进」按工作日提醒你关注尚未收到回复的岗位。满 7 个工作日可复制追问草稿，由你决定是否发送。 |

<details>
<summary><strong>各平台如何判断投递结果？</strong></summary>

| 平台 | 需要核对的结果 |
| --- | --- |
| BOSS 直聘 | 核对招聘方身份，确认聊天框里出现了本次发出的完整消息。仅打开聊天框不能确认已发送。 |
| 猎聘 | 「聊一聊」会使用猎聘 App 预设的招呼语，请提前核对文案。打开会话后再检查实际内容。 |
| 智联招聘、前程无忧 | 查看平台的简历投递结果。外部网申岗位需要自行到指定网站申请。 |

平台登录状态分别保存，可单独调整优先级和每日目标。默认使用内置浏览器，批量自动沟通需要 Camoufox。可选的 CloakBrowser 仅支持采集。只想自己回复 HR 时，在「自动沟通」页关闭「HR 回复自动跟聊」。

</details>

### 投完之后

「任务进度」会分别记录**投递结果**和**求职进展**。一个岗位可以同时显示「已投递」和「已约面」，也可以录入下一场面试的时间，接收日程提醒。

- **结果不明**　遇到「待核实」先打开原会话。已经发出就手动确认，确定没发出再重新入队，避免重复联系。失败卡可复制诊断摘要，卡在队列中的任务可撤回。
- **准备面试**　在「简历中心」的个人故事库整理项目素材，结合目标岗位做[模拟面试](#模拟面试)。
- **复盘投递**　按平台和匹配档位查看回复、面试等结果。样本较少的分组会标明「样本不足」。可导出 CSV 明细、汇总表和 PDF 报表。
- **比较 Offer**　在「数据统计」按年总包比较不同报价，结合个人偏好调整各项权重，并对照原文核实差异。

<details>
<summary><strong>查看数据统计界面</strong> · 48 条虚构岗位记录</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/stats-dark.png">
  <img src="assets/readme/stats-light.png" width="100%" alt="BossClaw 数据统计示例，展示岗位状态分布、AI 匹配分布、常见优势和技能缺口。">
</picture>

「投递归因」里的回复率统计 HR 是否回应，也计入明确拒绝。「投递漏斗」里的「已回复」统计的是 AI 跟聊成功发出的回复。

</details>

<details>
<summary><strong>定时任务、后台运行与备份</strong></summary>

「定时任务」可以按星期和时间安排采集、投递或备份，指定平台和单轮上限。默认关闭窗口会收进系统托盘，后台任务仍可继续运行。需要完全退出时，请从托盘菜单退出。通知支持设置免打扰时段。

可以在「设置 → 数据管理」导出、恢复或清空本地数据。更换设备或重装前建议先备份。模拟面试记录独立保存，请另点「导出面试记录」。

</details>

## 模拟面试

在工作台的待确认岗位卡上点击「面试」，用这份 JD 和自己的简历练习。系统会根据回答继续追问。练习结束后，可以逐题查看反馈和漏答要点，对比两次练习的表现。同一岗位反复漏掉的要点会汇总到简历中心，方便下一次针对性练习。

> [!NOTE]
> **模拟面试仍在试用阶段**，尚未完成全面测试。需要模型 API Key，不支持 Agent 代答。文字作答无需语音包。部分优化代码暂未开源，安装包与仓库源码可能存在差异。

<details>
<summary><strong>开启本地朗读和语音作答</strong> · 可选</summary>

在「设置 → 语音」按需下载。Kokoro 或 MeloTTS 用于朗读，SenseVoice 在本机把回答转成文字，提交前可以修改转写结果。

Windows 用户也可以在仓库根目录运行 [语音包安装脚本](enable-speech-packs.cmd)。

```powershell
.\enable-speech-packs.cmd                            # 默认安装 Kokoro 和 SenseVoice
.\enable-speech-packs.cmd -Packs melo -TtsPack melo  # 安装并切换到 MeloTTS
.\enable-speech-packs.cmd -Packs all                 # 安装全部四套资源
```

**手动下载**可使用 [v2.6.2 语音资源](https://github.com/YanQuan-dozzy/Boss-Claw/releases/tag/v2.6.2) 和 [校验清单](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.2/speech-packs.json)。

| 用途 | 资源 |
| --- | --- |
| 朗读 | [Kokoro](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.2/kokoro-multi-lang-v1_1.tar.gz) · [MeloTTS](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.2/vits-melo-tts-zh_en.tar.bz2) |
| 语音识别 | SenseVoice 的 [模型](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.2/sensevoice-model.int8.onnx) 和 [词表](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.2/sensevoice-tokens.txt) 需同时下载 |
| 自定义朗读音色 | [ZipVoice](https://github.com/YanQuan-dozzy/Boss-Claw/releases/download/v2.6.2/zipvoice-clone-int8.tar.gz) |

把文件放在同一目录，运行 `.\enable-speech-packs.cmd -Packs all -SourceDir D:\downloads` 优先安装本地文件。请把路径替换为实际下载目录。缺少的文件会尝试联网下载。

</details>

## 数据与隐私

BossClaw 在本机解析简历，默认将画像、岗位队列、平台登录状态和模型配置保存在当前设备。**使用在线模型时，部分求职信息会发给你选择的服务商。**

| 使用场景 | 信息去向 |
| --- | --- |
| 本地筛选、星标、备注、统计 | 在本机处理。星标和私人备注不加入模型提示词。 |
| AI 画像、岗位分析、定制简历、模拟面试 | 你配置的模型服务会收到任务所需的简历内容、职位描述或作答文本。使用外部 Agent 代答时，Agent 会收到相应的提示词。 |
| 登录、投递与跟聊 | 招聘平台接收相应操作和发送内容。AI 跟聊还会使用会话上下文生成回复。 |

只操作本人有权使用的账号，遵守招聘平台的服务协议和访问限制。请勿共享 Cookie、令牌或登录会话。禁止违规收集或出售他人信息、伪造履历、批量骚扰、多账号群控或绕过平台验证及限速。遇到验证码、账号异常、访问受限，或无法确认岗位、沟通对象和发送结果时，**立即暂停，回到平台人工核实**。

## 接入外部 Agent

使用 Claude、Cursor、WorkBuddy 等 MCP 客户端，可通过 [BossClaw MCP](mcp/bossclaw-mcp/README.md) 查看任务状态、切换页面、暂停投递。未配置模型 API Key 时，外部 Agent 还可以生成职业画像、分析岗位、撰写招呼语或定制简历。

<details>
<summary><strong>启用本地控制桥与配置 MCP</strong></summary>

1. 安装 Node.js 20 或更高版本，按 [MCP 配置说明](mcp/bossclaw-mcp/README.md#12-注册到-mcp-客户端) 注册 [stdio 服务入口](mcp/bossclaw-mcp/bin/bossclaw-mcp.mjs)。服务只依赖 Node.js 内置模块。
2. 直接打开安装版时控制桥默认关闭。可用 `bossclaw_app_start` 启动，或以 `--control-bridge` 参数启动应用。源码启动脚本 `start-bossclaw.cmd` 默认开启，可用 `--no-agent` 关闭。
3. 用 `bossclaw_app_state` 读取应用状态。代答时，使用 `bossclaw_agent_tasks` 领取任务，生成结果后通过 `bossclaw_agent_submit` 回填。

控制桥仅监听 `127.0.0.1:17650`，除健康检查外需要令牌。请只授权可信客户端，妥善保管 `control-bridge.json`。通过 MCP 触发真实发送前，必须由用户在应用内打开全自动模式。可用动作及限制见[控制逻辑](desktop-app/src/lib/controlRuntime.ts)。

</details>

## 本地开发

从源码运行需要 **Node.js 20+** 和 **npm 10+**，推荐使用 Node.js 22。

```bash
git clone https://github.com/YanQuan-dozzy/Boss-Claw.git
cd Boss-Claw/desktop-app
npm ci
npm run build
npm start
```

Windows 下也可在仓库根目录依次运行 [install-deps.cmd](install-deps.cmd) 和 [start-bossclaw.cmd](start-bossclaw.cmd)。需要热更新时使用 `start-bossclaw.cmd --dev`。

<details>
<summary><strong>项目结构、开发调试与打包</strong></summary>

桌面端基于 Electron、React、TypeScript 和 Vite 构建。渲染进程通过预加载脚本调用主进程，主进程负责窗口、平台会话与文件存储。岗位队列和简历正文由主进程独立保存。

| 入口 | 负责的功能 |
| --- | --- |
| [electron/](desktop-app/electron/) | 主进程、预加载脚本、本地控制桥和[平台适配](desktop-app/electron/preload/platform-adapters.cjs) |
| [src/pages/](desktop-app/src/pages/) · [src/store/](desktop-app/src/store/) | 工作台、简历中心、统计等页面与状态管理 |
| [src/lib/bossclaw/](desktop-app/src/lib/bossclaw/) | 简历解析、匹配、投递调度和结果分析 |
| [skills/](desktop-app/skills/) | 内置 AI 技能，可在设置页导入自定义 `SKILL.md` |
| [bridge/](desktop-app/bridge/) · [camoufox/](desktop-app/camoufox/) | 可选的 OpenClaw 桥接与 Camoufox 引擎 |

在 `desktop-app/` 下调试时，先在一个终端运行 `npm run dev`，再在另一个终端运行 `npm run dev:electron`。

```bash
npm run verify          # 类型检查、ESLint 和构建
npm run package         # Windows 安装版与便携版
npm run package:linux   # AppImage 和 deb
npm run package:mac     # DMG 和 ZIP，需在 macOS 上运行
```

向 `main` 或 `master` 推送时，如果只改了文档、README 配图或架构图，GitHub Actions 会跳过打包。代码和文档一起修改时仍会构建。应用会直接读取内置技能的 `SKILL.md`，因此修改技能也会触发构建。

如需单独打包，可在「Actions → Build」中选择「Run workflow」。推送 `v*` 或 `release-*` 标签仍会触发构建和发布。详见[跨平台构建流程](.github/workflows/build.yml)、[打包配置](desktop-app/package.json)和[桌面端架构](desktop-app/README.md#公开架构)。

</details>

## 反馈与许可

如果 BossClaw 对你有帮助，欢迎给项目点个 Star。

遇到问题先查阅[常见问题](desktop-app/README.md#常见问题)和 [Wiki](https://github.com/YanQuan-dozzy/Boss-Claw/wiki)。[提交 Issue](https://github.com/YanQuan-dozzy/Boss-Claw/issues/new) 时请附应用版本、操作系统、复现步骤和报错信息。可在「设置 → 数据管理 → 导出排障包」收集诊断信息。**分享前请检查并移除个人信息、简历、密钥和登录凭据。**

BossClaw 由 [YanQuan-dozzy](https://github.com/YanQuan-dozzy) 独立开发，采用 [Apache License 2.0](LICENSE)。复制、修改或再分发时请保留 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)，标明实质性修改并遵循[署名说明](ATTRIBUTION.md)。

本项目与各招聘平台及其运营方无隶属、代理、合作或背书关系。第三方页面和服务随时可能变化，项目不保证岗位信息的真实性、持续可用性或求职结果。请自行核实信息，决定是否启用自动化功能，并对账号操作和发送内容负责。
