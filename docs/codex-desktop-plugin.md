# AI-HUB for Codex（Codex 桌面端插件，Beta）

这个仓库除了原来的 DSH 插件，还带一个**装进 Codex 桌面端「插件」目录**的桥接插件。
手机仍然使用 AI-HUB App 和原来的 DSH 配对协议；区别只是电脑端的数据源换成了 Codex app-server。

> 当前是 Beta。先看文末「当前边界」，不要把未接通的能力当成已经可用。

## 它是怎么接上的

Codex 插件只能打包技能、MCP 服务器、hooks 和资源，不能直接改 Codex 的界面。这里组合使用：

- `codex-plugin/.mcp.json`：启动一个很小的 stdio MCP 服务器 `codexMobile`，提供
  `codex_mobile_pairing_qr`（在对话里直接返回二维码 PNG）、`codex_mobile_open_pairing`
  （打开本机浏览器配对页）、`codex_mobile_usage`（查询 Codex 额度与 token 用量）、`codex_mobile_start`、`codex_mobile_status`、
  `codex_mobile_stop` 工具。
- `codex-plugin/skills/connect-phone/SKILL.md`：告诉 Codex 在用户要求「手机连上 Codex」时调用配对工具。
- `codex-plugin/hooks/hooks.json`：`SessionStart` 时后台执行 `ensure-bridge.mjs`，自动把桥接拉起来
  （Codex 对插件 hooks 有信任审核；不信任也不影响用 MCP 工具手动启动）。
- `lib/codex-host/host.mjs`：本地桥接进程。它**复用** `dsh-mobile-plugin` 原来的配对、端到端加密、
  设备凭据和 `/api/mobile/v1/*` 路由，只把 DSH 会话网关替换成
  `lib/codex-host/gateway.cjs`，背后调用本机 Codex app-server 的 JSON-RPC 协议。

手机 App 不需要任何 Codex 专用模式，也不需要改 App。

## 安装

先在仓库根目录构建自包含插件包：

```powershell
node scripts/build-codex-plugin.mjs
```

产物在 `dist/ai-hub-codex-marketplace/`，需要 Node 20.17+（脚本会自动加上 Node 20/22 所需的
`--experimental-require-module`）。也可以直接拿已经构建好的
`dist/ai-hub-codex-marketplace.zip` 解压。

在解压出来的 marketplace 目录（含 `.agents/plugins/marketplace.json` 的那一层）执行：

```powershell
codex plugin marketplace add <marketplace 目录的绝对路径>
codex plugin add dsh-mobile-codex@ai-hub-codex
```

然后重启 Codex / ChatGPT 桌面端，在 **插件（Plugins）** 里确认 **AI-HUB for Codex** 已安装并启用。
`codex mcp list` 应能看到 `codexMobile`（状态 enabled，工作目录在插件缓存目录下）。

如果 Codex 插件页已经能读到这个本地 marketplace，也可以直接在插件页里点安装，不用执行第二条
`codex plugin add`。

## 配对

插件启用后，在一个新会话里对 Codex 说：

> 把手机连上 Codex，显示配对二维码。

Codex 会调用 `codex_mobile_pairing_qr`，把配对二维码 **直接作为图片显示在当前对话里**；
同时返回 `http://127.0.0.1:51890/codex-mobile` 这个电脑本机控制台地址。该地址会跳转到
**复用自原插件的完整控制台**（配对二维码、允许配对 / 远程控制开关、网络配置、流量与设备），
不再是一个单独的简化配对页。在 **AI-HUB 手机 App** 里扫描二维码即可；也可以让 Codex 调用
`codex_mobile_open_pairing`，改在电脑浏览器打开控制台。控制台只在电脑本机可打开。

Codex 的插件平台没有给“插件详情页”自定义按钮/面板的接口。这里把清单里的 **Website（网站）**
链接指向了本机配对页 `http://127.0.0.1:51890/codex-mobile`：MCP 服务器或 SessionStart hook 启动桥接后，
在 Codex 的插件详情里点这个链接，就会在电脑浏览器打开完整控制台。也可以在对话里用默认提示 /
连接手机技能，让 `codex_mobile_pairing_qr` 把二维码图片直接显示在对话里（或由
`codex_mobile_open_pairing` 打开浏览器控制台）。

也可以不经过 Codex 对话，直接在电脑浏览器打开上面那个本地地址；桥接没在跑时，可在会话里让
Codex 调用 `codex_mobile_start`，或手动运行插件里的 `scripts/ensure-bridge.mjs`。

### 和原 DSH 移动端插件共存

- DSH 的 `dsh-mobile-plugin`：默认局域网端口 **51887**，状态在 `~/.dsh/`。
- Codex 桥接：默认端口 **51890**，状态在 `~/.dsh-codex-mobile/`（独立实例号、票据、设备凭据）。
- 两个可以同时运行，在 AI-HUB 里是两台不同的电脑，各自配对。
- Codex 桥接的 HTTP 服务默认监听 51890，状态在 `~/.dsh-codex-mobile/`；完整控制台里开启远程控制后，
  会像原版插件一样按需启动 DSH sidecar（自动选择空闲端口）与配置的隧道，状态和 DSH 实例隔离。
- 需要换端口时设置环境变量 `CODEX_MOBILE_PORT`；不要把 Codex 桥接设成 51887，否则就会和 DSH 冲突。
  当前端口被占时不会自动改端口，需要换一个 `CODEX_MOBILE_PORT` 重启桥接。

## 当前边界

已经接通并在合成客户端/真实 Codex 会话上验证的：

- 配对握手与协议 v2 请求/响应信封（直接复用原 `dsh-mobile-plugin` 的路由与加密代码）。
- 列出 Codex **当前账号、可见、未归档的普通交互会话**，自动翻页（每页 100 条）；
  新建但还没被 Codex 状态库索引的会话会通过 `thread/read` 和内存目录补齐。
- 列出 Codex 桌面端的项目，包括暂时还没有对话的空项目；未归入项目的可见会话按 `cwd`
  合成工作区。项目列表从实验性 `project/list` 读取，旧版 Codex 不支持时自动退回按目录分组。
- 读取已保存的对话正文（只投影用户文本和最终助手文本；不重放工具、推理、隐藏回复）。
- 读取 Codex 模型目录、为会话选择模型、给新建会话使用当前账号目录里的默认模型。
- 给原 Codex 线程发文本：在提交前先落盘投递记录，收到 Codex 原生 `turnId` 才确认，重复的
  `clientMessageId` 不重复发送。中断当前 turn、改名、分叉的网关方法已实现，但还没有做真实手机端到端验证。
- 会话 SSE 流：复用原协议的加密帧；Codex 已保存的用户/最终助手消息通过 live-tail 轮询补齐
  （不是模型 token 级实时流）。
- 会话内用量统计：读取 Codex 的 `thread/tokenUsage/updated`，映射成移动端原有的
  `tokenUsage` / `sessionStats` / `contextPressure` 投影，聊天里可显示 token 用量和上下文占用圆环；
  桥接重启后从该线程 rollout 尾部的 `token_count` 事件恢复最近一次统计。
- Codex 用量查询：MCP 工具 `codex_mobile_usage` 通过 app-server 的
  `account/rateLimits/read` 和 `account/usage/read` 读取当前账号的额度窗口、重置时间、
  累计 token 和最近每日 token。
- 手机端用量统计：Codex 桥接注册 `codexMobileStats` 服务，复用移动端的
  `/api/mobile/v1/stats/overview`，把同一份 Codex 账号 token 数据映射成原有的六档
  `overview` / `ranges`（累计、每日、范围合计、热力图）。Codex 只提供账号级每日总 token，
  没有按真实会话、模型或输入/输出拆分的完整数据，因此页面里的会话 / 模型卡片是汇总占位，
  只有总量和每日趋势来自 Codex。`fresh=1` 会绕过短时缓存重新读取；普通轮询在 15 秒内复用同一份结果。

还没有接通 / 明确不支持的：

- 完整控制台里的公网中转 / Cloudflare 等网络功能复用 DSH 移动层；本次验证了局域网
  sidecar 和 Cloudflare 的健康检查可达 Codex 桥接，但完整的手机端远程对话与离线推送还没有做全链路验收。
- 控制台里与 DSH 宿主强绑定的功能（例如自动更新插件、DSH 专属网络服务）仍会显示，但不代表
  Codex 桥接都实现了；不要把其中的自动更新当成 Codex 插件更新入口。
- **Codex 单写者锁**：Codex 的同一线程同一时刻只允许一个应用写入，这是 Codex 自身限制。
  Codex 桥接在手机侧一轮结束后会重启自己的 app-server 释放写锁，让桌面端重新打开并继续；
  但桌面端当前打开着某条会话时，手机侧再向同一线程发送仍会被 Codex 拒绝（返回 409 busy），
  此时请关闭桌面端会话，或在手机/桌面端另建聊天分支。无法让两个独立应用同时写同一条线程。
- **审批转发**：Codex 发来的命令/文件/权限请求当前会被 bridge 明确拒绝（decline），不会出现在手机上。
  需要让手机审批的回合会失败；请在电脑上处理审批，或等后续接入。
- 图片/附件上传、图片生成、语音、工作区目录管理、Git/终端/定时任务等 DSH 专属功能。
- 手机端的 Codex 额度窗口专用 UI：5 小时 / 每周已用百分比与重置时间仍通过
  `codex_mobile_usage` 在 Codex 对话里查看；原生 AI-HUB 用量页展示的是 token 统计，
  不展示这些额度窗口。Codex 账号级总 token 与每日 token 之外的真实会话 / 模型 /
  输入输出拆分也没有数据来源。
- 已归档会话、子代理/隐藏/`ambient` 内部线程、其他账号/机器的会话、Codex Cloud 任务。
- Codex Cloud / 官方手机远控的中继服务没有使用；不要把它和 OpenAI 官方远程连接混为一谈。

## 构建与验证

- 构建：`node scripts/build-codex-plugin.mjs`（输出到 `dist/ai-hub-codex-marketplace/`）。
- 回归：`node --test test/codex-host.test.cjs test/codex-read-model.test.cjs test/codex-desktop-delivery.test.cjs test/stats-ledger.test.cjs test/native-*.test.cjs`。
- 安装烟测：在隔离 `CODEX_HOME` 里执行 `codex plugin marketplace add ...`、`codex plugin add ...`、
  `codex mcp list`，确认 `codexMobile` 被 Codex 识别。
- 协议联调：用遵循 `docs/mobile-api-contract.md` 的合成客户端完成配对、列表、历史、模型、发送回执
  和 SSE 帧解密。实际 AI-HUB 图形界面没有在本次环境里做端到端点击验收；模型实际生成回复还依赖
  Codex 账号可用的模型目录（把不适用于当前账号的 `config.toml` 默认模型拿来测试会得到 Codex 自己的
  `model_not_found`）。

## 相关文件

- `codex-plugin/`：Codex 插件模板（manifest、`.mcp.json`、技能、hook、MCP 脚本）。
- `lib/codex-host/`：桥接宿主、Codex app-server 客户端与网关映射。
- `lib/host/codex-*`：Codex 会话读取、实时补尾与原生投递回执适配。
- `scripts/build-codex-plugin.mjs`：构建脚本。
- `dist/ai-hub-codex-marketplace/`：构建产物（交给 Codex 的 marketplace 根目录）。
