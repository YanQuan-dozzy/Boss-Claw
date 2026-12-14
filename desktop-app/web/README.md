# BossClaw Web 预览版

在可信的个人服务器上运行一个单用户工作区。浏览器直接渲染原 React 界面，Node 负责登录、存储、模型请求和按需启动的 Chromium。无需 Electron 进程或远程桌面。工作台内的招聘网页用截图呈现，操作后刷新。

## 在本机启动

使用 Node.js 22、npm 10 和已安装的 Chromium。从仓库根目录执行以下命令。首次运行生成一份独立访问密码，后续启动请保留该文件。

```sh
cd desktop-app
npm ci --ignore-scripts
npm run build:web
umask 077
export BOSSCLAW_DATA_DIR="$HOME/.bossclaw-web"
mkdir -p "$BOSSCLAW_DATA_DIR"
export BOSSCLAW_PASSWORD_FILE="$BOSSCLAW_DATA_DIR/access"
test -e "$BOSSCLAW_PASSWORD_FILE" || openssl rand -hex 24 > "$BOSSCLAW_PASSWORD_FILE"
export BOSSCLAW_CHROMIUM="$(command -v chromium)"
npm run start:web
```

在本机打开 http://127.0.0.1:18445/ ，使用 access 文件内的密码登录。默认仅监听回环地址。已有桌面环境请单独创建工作区，Web 安装跳过了 Electron 的安装脚本。

## 配置

| 环境变量 | 用途 |
| --- | --- |
| BOSSCLAW_PASSWORD_FILE | 必填。至少 8 字符的口令文件，建议权限 0600。更换后重启服务。 |
| BOSSCLAW_DATA_DIR | 工作区路径，默认 ~/.bossclaw-web。目录权限 0700，每个目录只运行一个实例。 |
| BOSSCLAW_HOST、BOSSCLAW_PORT | 绑定地址和端口，默认 127.0.0.1 和 18445。 |
| BOSSCLAW_ORIGIN | 浏览器地址，包含协议、主机和非默认端口，末尾不含斜线。反向代理须保留 Host 和 Origin。 |
| BOSSCLAW_CERT、BOSSCLAW_KEY | HTTPS PEM 证书链与私钥路径。直接绑定非回环地址时必须配置 HTTPS。 |
| BOSSCLAW_CHROMIUM | Chromium 可执行文件完整路径，服务不会下载浏览器。 |
| BOSSCLAW_PROXY_ORIGIN、BOSSCLAW_PROXY_PORT | 可选，须同时设置。前者为第二个 HTTPS 入口的完整来源，须与主入口使用不同的主机名。后者为本机反向代理连接的回环端口。 |
| BOSSCLAW_LLM_BASE_URL、BOSSCLAW_LLM_MODEL、BOSSCLAW_LLM_API_KEY | 同时配置三项启用 OpenAI 兼容模型。地址以 /v1 结尾，服务端固定目标和模型。建议使用仅服务账号可读的环境文件。 |
| BOSSCLAW_LLM_CONTEXT | 模型上下文长度，默认 128000。请按上游声明配置。 |

仅在受控私网使用，远程访问请使用受信任的 HTTPS。可将反向代理指向回环地址，保留请求路径与 Host，不缓存，读取超时应长于 240 秒。所有设备共用工作区和招聘平台登录状态。登录会话有效期为 7 天，服务重启后须重新登录。退出 Web 与退出招聘账号是两项独立操作。

## 可选的第二个 HTTPS 入口

若要保留原有入口，同时通过本机反向代理提供域名访问，可将 BOSSCLAW_PROXY_ORIGIN 设为 `https://workspace.example:8446`，并将 BOSSCLAW_PROXY_PORT 设为 `18446`。请替换为自己的受信任域名并配置证书。代理须保留原始 Host 和 Origin 并转发到 `http://127.0.0.1:18446`。不要在相同域名的其他端口托管不受信任的服务。

两个入口独立登录和退出，共用同一份工作区、分析队列、定时计划和招聘浏览器。只需启动一个 Node 进程。两项变量默认均不设置，第二个入口此时不监听。

## 验证与使用

1. 导入简历并检查提取后的文字，点击生成画像。启用 AI 时，简历和岗位相关内容会交由配置的模型服务商处理。核对画像来源和事实后保存。
2. 在工作台手动启动浏览器，打开具体岗位，读取并核对岗位，加入任务。遇到平台要求验证时由本人完成。队列用于人工审核。请遵守招聘平台条款。
3. 标题栏显示已同步后再离开。在另一设备重新打开可读取最新快照。两个窗口同时编辑同一组数据时，后提交的旧版本会被拒绝。请复制未保存改动，刷新后手工合并。
4. 备份前停止服务。离线保存整个私有数据目录，包括 state.json 和 Chromium 配置，不要提交到 Git。恢复时使用原版服务和备份目录。桌面版数据独立，切回桌面版不会同步此处的新改动。

## 岗位筛选与复核

工作台和本机 MCP 共用服务端匹配规则。根据岗位实际提供的信息检查黑名单、城市、薪资、截止日期、JD 排除词、岗位性质和 HR 活跃度等条件。招聘页未展示的字段可能无法用于筛选。重复岗位不会重复入库。

- 「待确认」包含通过硬条件且达最低入队分的岗位。默认 60 分，等于门槛也通过。设为 0 仍会过滤不推荐及命中硬条件的岗位。完全未配置模型时使用本地估分。
- 「已过滤」显示具体原因。修改筛选偏好后，可选中原岗位重新评分。
- 「待复核」表示已配置模型，但请求失败或模型未给出有效分数。此时不生成可用招呼语，批量确认也会跳过。恢复后点「重新评分」，服务端使用保存的岗位内容和最新偏好重新分析，保留原 ID、备注和星标。
- 「已确认」只记录人工审核结果，可撤回，不会启动投递或给招聘方发消息。

MCP 的 match 接收当前 revision 和一个 job，重试时改传 retryId，两者只能传一个。jobs 返回的 status 为 skipped 时，review 为 true 表示待复核，其他情况表示已过滤，原因见 reason。重试前重新查询 revision。

## 服务端计划和备份

在「定时任务」设置每日备份或重建画像。两项默认关闭，按服务器显示的时区运行，错过不补跑。手动备份和定时备份都将工作区数据写入数据目录下的 backups，保留最近 14 份快照。恢复时先停止服务并另存当前 state.json，将选中的快照复制为 state.json，文件权限设为 0600 后再启动。快照不包含招聘浏览器资料、Web 登录密码和独立的 web-schedule.json 计划文件。画像计划会经配置的模型处理简历，启用前请核对模型和数据范围。

## 可选的 Unix 本机 MCP

启动 Web 服务时设置 BOSSCLAW_WEB_MCP=1，同一系统用户的 stdio 客户端通过私有工作区下的 agent.sock 连接。任何能访问该套接字的进程都具有工作区操作权限，只对可信本机启用。下面两条绝对路径须改为自己的检出根目录和正在使用的私有数据目录。桌面 MCP 仍使用原入口。

```json
{
  "mcpServers": {
    "bossclaw-web": {
      "command": "node",
      "args": ["/path/to/Boss-Claw/mcp/bossclaw-mcp/bin/bossclaw-web.mjs"],
      "env": { "BOSSCLAW_DATA_DIR": "/path/to/private-data" }
    }
  }
}
```

工具前缀为 bossclaw_web_。先用 status 读取 revision。profile、jobs、schedules 分别查询画像、岗位和计划。backup 保存快照。set_resume 写入正文，替换已有正文时要求 replace 和当前版本，先备份再清空旧画像和方向。rebuild_profile 和 match 返回异步任务，使用 task 和任务 id 查看结果。开着网页时请在外部修改后刷新，避免编辑旧快照。没有登录、投递或消息发送工具。

## 测试

```sh
npm run test:web
npm run build:web
npm run test:web:smoke
npm run build
```

浏览器测试使用临时目录、模拟模型和离线岗位，不需要真实账号或 API Key。它会检查登录、跨窗口冲突、画像失败保护、关页后的岗位分析、批量确认、模型恢复后的重新评分、定时计划、备份与重启恢复。最后一条命令验证原桌面构建。

## 范围

仅支持一位使用者。招聘浏览器为单页会话，支持四个招聘平台的受限页面导航。未实现多标签、文件上传到平台、自动采集、自动沟通、投递或桌面 MCP 控制桥。生成职业画像和手动加入岗位后的分析在独立 Worker 中执行。看到“服务端分析中”即可关闭网页，服务进程存活时，完成的结果会自动保存。每次仅接收一个任务，分析期间若简历、岗位队列或偏好已修改，旧结果不会写回。尚未完成的任务不跨进程重启恢复。其他依赖 React 的操作需要保持页面打开。浏览器侧状态保存在内存，简历、画像、队列和偏好经版本校验写入服务器。服务端文件未作应用层加密。请使用独立的非特权系统账号、受保护的数据卷和受限出站网络。
