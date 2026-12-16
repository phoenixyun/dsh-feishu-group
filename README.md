# dsh-feishu-group

飞书（Lark）渠道插件：**群聊干活，私聊总控**。

- **群聊 = 项目现场**：一个项目拉一个飞书群，群绑到发起它的 DSH 会话，群里说话回到同一个上下文，别人还能围观进度。
- **私聊 = 总控台**：不绑项目，管全局——列会话、切会话、开新对话、中断、自检；建群也从这里最顺手。

电脑上的 DSH agent 干活，结果回到飞书。

模仿 [`xcisxc29/dsh-wechat`](https://github.com/xcisxc29/dsh-wechat) 的思路，把微信换成飞书，
并用本机已配置好的 `lark-cli` 承担登录、令牌和事件订阅——插件本身不保存任何密钥。

## 它能做什么

- **群聊优先**：说「建个群」就建群并绑到当前会话（成员自动带上你和机器人），群名之外还能留一条 `origin` 说明这个群打哪来；`chat_id` 可以接管已有的群而不新建。
- **私聊总控**：`/list`、`/switch`、`/new`、`/current`、`/cancel`、`/diag` 都在私聊里用，管的是全部会话。
- **双向文字**：飞书私信或群消息变成 DSH 提示词，agent 的回复发回飞书。
- **每条回复带 token 账**：回复卡片最尾部显示本轮 tokens：合计、输入、缓存读、缓存写、输出；一轮里多次模型调用（工具调用后的再次提问）逐次累加，正文再长被折叠也不截掉这一行。
- **文件双向**：agent 可以调用 `send_to_feishu` 把图片/视频/文件直接发到手机；
  图片和视频在飞书里直接显示，其他类型作为附件。
- **一个飞书聊天 = 一个 DSH 会话**：会话 ID 持久保存，DSH 重启后仍接在同一个会话日志上。
  同一个会话在 DSH 桌面界面里也能看到、能继续聊。
- **在手机上回答弹窗**：需要你确认的操作（权限提示）和选择题会以**编号选项**的形式发到飞书，
  桌面不再弹窗；直接回复 `1` / `2`（或 `允许` / `拒绝`、编号列表）即可继续。
  未绑定飞书的会话仍然在桌面回答，互不影响。
- **手机人格**：每个飞书会话的 agent 都会拿到 `[渠道：飞书]` 提示段，
  知道对方在手机上、看不到这台电脑，回复要短、要看东西就直接发文件。

### 弹窗是怎么被"搬到手机"的

DSH 的权限提示和选择题都是** waterfall 事件**：`approval/request` 与
`user-questions/request`，谁先返回结果谁就"认领"这次请求，否则调用 `next()` 交给下一位。
桌面应答器会一直等它的 UI 面板，所以**必须先于它运行**才能避免弹窗：

```js
ctx.on('approval/request', onApproval, { global: true, prepend: true })
ctx.on('user-questions/request', onQuestions, { global: true, prepend: true })
```

- `prepend: true`：抢在桌面应答器之前认领，对话框因此不会弹出来；
- `global: true`：这两个事件按 agent 作用域过滤，而本插件不属于任何 agent，
  不加这个标志监听器会在执行前就被过滤掉。

只认领**恰好绑定在该会话上的飞书聊天**（`chatForSession`，精确匹配）。未绑定、或
被撤回（`signal` abort）、或回复无法理解时，一律 `next()` 交还桌面——**权限提示绝不猜**。
挂起期间，这个聊天的下一条消息会被当作答案；不是答案就重复提示并**不再转发给 agent**
（否则会把一条没人能回答的提示后面的工作堵住）；发 `/cancel` 撤回。

## 与微信版的区别

| | dsh-wechat | 本插件 |
|---|---|---|
| 传输 | 腾讯 iLink 网关 + 扫码绑定 | 本机 `lark-cli`（已登录的飞书应用） |
| 收消息 | 长连接网关 | `lark-cli event consume` 子进程（NDJSON） |
| 发消息 | 协议直连 | `lark-cli im +messages-send` |
| 依赖 | `qrcode`、`silk-wasm` | 仅 Node 内置模块（零第三方依赖） |

## 安装

插件目录就是本仓库。把它装进 desktop profile：

```powershell
dsh plugin --profile desktop add C:\Users\Abaiy\Downloads\dsh-feishu-group
```

然后在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 里加上包名：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-feishu-group"
      ]
    }
  }
}
```

重启 DSH。启动后宿主行会自动订阅飞书事件（`autoStart: true`）。

### 通过插件市场（自定义插件索引）安装

本仓库根目录带一份 `index.json`（插件市场索引格式 1），所以这个仓库本身就能当索引源：

1. 启用「自定义插件索引」组合包 `@deepseek-ai/dsh-experimental-plugin-market-bundle`（给「插件」页加一个**发现**标签）。
2. 在发现/设置里添加索引源：`git+https://github.com/phoenixyun/dsh-feishu-group`
   （Git 源默认读默认分支根目录的 `index.json`；写在子目录时用 `?path=…&ref=…`）。
3. 搜「飞书」或 `feishu`，装对应版本。

索引里的版本按 **Git 提交固定**（`source.commit`），所以每个新版本都要在 `index.json` 里加一条 `versions`（`version` + `publishTimestamp` + `commit` + `engines.dsh`），否则市场看到的一直是旧提交。

`engines.dsh` 声明在 `package.json` 里，市场会据此判断兼容性（不兼容的版本不给默认安装）。

> 注：npm 上的 `dsh-feishu-group` 这个名字属于别人（`moyuanhua`，v0.5.17），所以**不要**按 npm 分发；要发 npm 得先改名或换成 `@phoenixyun/dsh-feishu-group` 这样的 scope。

## 使用

在飞书里私信这个机器人：

```
你好
```

第一次发消息时会自动建一个 DSH 会话并把该聊天绑上去。这个会话建在**单独的工作区**里
（默认 `$DSH_HOME/feishu`，标题「飞书会话」），所以它和你在桌面上开的任何会话一样，
会出现在侧边栏、可以被搜到、可以从桌面接着聊。

### 会话来自你的 DSH，不是插件自己的列表

`/list` 列的是**整个 DSH 的会话**，按工作区分组（数据来自 workspace registry +
sessionQuery），不是「这个渠道用过的会话」。所以手机可以直接接上一个你以前在桌面开的、
或者别的渠道开的会话：

```
/list
▸ 微信会话
1. 微信对话操作指示 ●
▸ 下载
2. 修复登录
3. ...

/switch 1          # 按序号
/switch 微信对话    # 按标题片段（唯一匹配才切）
/switch session-abc # 按 session id
```

切换后这个飞书聊天的消息就进那个会话，回复也从那个会话回过来；`/current` 显示当前绑的是谁。
自然语言也可以——对 agent 说「切到微信那个对话」，它有 `list_dsh_sessions` /
`switch_dsh_session` 两个工具可以直接完成切换，不需要你记序号。

### 拉一个群出来讨论

对 agent 说「建个群」，它调 `create_feishu_group` 建群，并把群**绑到发起这次调用的那个会话**
——所以从网页端、桌面端那种还没绑飞书的会话里说也成立，建完群里说的话直接回到同一个会话，
上下文不丢。群里除了你，还一定会带上机器人（带人失败时会降级成先建空群再补人）。

| 参数 | 作用 |
|---|---|
| `name` | 群名，必填 |
| `origin` | 可选，建完作为第一条消息发进群（一行说明这个群打哪来） |
| `users` | 可选，额外邀请的 `ou_...`；默认邀请本机档案里的所有者 |
| `chat_id` | 可选，`oc_...`。传了就**接管这个已有群**而不新建，用来补绑「建好了但没绑上」的群 |

注意群里要不要 @机器人 才收消息，取决于飞书应用有没有「接收群内所有消息」权限；
插件本身不解析 @，看到什么就跑什么。

| 指令 | 作用 |
|---|---|
| `/new 名称` | 在飞书工作区里开新对话 |
| `/list` | 列出全部 DSH 会话（按工作区分组，● = 正在运行） |
| `/switch N` / `/switch 名字` | 接到任意一个已存在会话 |
| `/current` | 当前接的是哪个会话、属于哪个工作区 |
| `/cancel` | 中断正在跑的任务 |
| `/compact` | 压缩当前会话的上下文（走 DSH 原生压缩命令，需会话空闲；原始历史仍保留在日志里） |
| `/diag`、`/status` | 自检：渠道状态 + 会话激活结果 |
| `/enable`、`/disable` | 开启/关闭渠道（选择会被记住） |
| `/help` | 指令表 |

## 设置

**设置 → 飞书**（DSH 的 Web 设置面板）里有完整的一页，不再是一个开关：

| 设置项 | 默认 | 实际影响 |
|---|---|---|
| 开机自动订阅飞书事件 | 开 | 启动时是否连飞书；保存后立即生效 |
| 手机人格提示词 | 见下 | agent 的人格提示段 + 每条飞书消息的前缀，**可编辑** |
| 单条回复最大字数 | 3500 | 超过就分条发送（200–20000） |
| 回合合并兜底（毫秒） | 20000 | 回合迟迟没有结束信号时，多久把已生成文字合并发出 |
| 重连静默（毫秒） | 400 | 回复流断开后等多久重连（0–30000） |
| 新会话工作目录 | 空 | 新会话落在哪个工作区；空 = `$DSH_HOME/feishu` |
| 在飞书上回答弹窗 | 开 | 权限提示/选择题发到飞书并隐藏桌面弹窗；关掉则全部留在桌面 |
| 新会话使用完全权限 | **关** | 开启后从飞书新建的会话直接拿 `danger-full-access` + `approval/policy: never`（手机用户不会卡在看不清的弹窗上，代价是那个会话不再征求同意）；老会话在开启后每条消息时拉齐。关掉则完全不动会话权限 |
| 允许非绑定会话推送 | 关 | 没有绑定飞书聊天的会话也能调 `send_to_feishu`；**仅当只有一个飞书聊天时生效**，有多个时仍拒绝 |

页面底部还有**查看诊断**：日志/状态文件路径、会话目录大小、`lark-cli` 身份、日志尾部。

默认人格提示词：

```
[渠道：飞书] 你在和飞书上的用户对话，对方在手机上，看不到这台电脑的屏幕和文件系统。
不要让他去“打开某个路径”或“看某个文件”。需要给他看东西时，直接发送：图片或视频会显示成照片/视频，其他文件会作为附件发过去。回复尽量简短，适合手机阅读。
```

### 设置是怎么存的

存在插件自己的 `$DSH_HOME/feishu/state.json` 的 `settings` 字段里，**不用** DSH 的
`dsh-settings` 命名空间——那个命名空间对 profile 安装的第三方插件不可用（能拿到的服务对象
没有 `register()`，实测日志是 `settings service unusable`）。页面通过插件自己的 JSON 路由
（`/.dsh-feishu-group/*`）读写，和参考的微信插件同一套做法：

| 路由 | 用途 |
|---|---|
| `GET /status` | 订阅状态、工作区、绑定聊天、会话数（不跑子进程，页面秒开） |
| `GET/POST /settings` | 读有效值 + 默认值 / 按字段校验后保存 |
| `POST /toggle` | 订阅 / 停止 |
| `POST /refresh` | 重新读会话目录 |
| `GET /diagnostics` | 日志路径、日志尾部、`lark-cli` 身份（按需调用，因为它要跑一次 CLI） |
| `POST /client-error` | 页面里的异常写进主机日志，否则浏览器端报错无处可查 |

`cordis.patch.yml` 里那一行的 `config` 是 **composition 基线层**（被用户设置覆盖）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoStart` | `true` | 基线；用户设置与 `/enable`、`/disable` 优先 |
| `identity` | `bot` | `lark-cli` 身份，收发都用它 |
| `cliPath` | `''` | 留空 = 自动探测 `lark-cli` 可执行文件 |
| `cliProfile` | `''` | 传给 `lark-cli --profile` |
| `eventKey` | `im.message.receive_v1` | 订阅的事件键 |
| `workspacePath` | `''` | 基线；用户设置优先 |
| `allowedChatIds` | `[]` | 非空时只有这些 chat id 能触达 agent |

## 前置条件（`lark-cli` 侧）

1. `lark-cli` 已登录并且机器人身份可用：

   ```powershell
   lark-cli whoami     # identity: bot, tokenStatus: ready
   ```

2. 飞书应用已开启事件 `im.message.receive_v1`，并具备权限 `im:message.p2p_msg:readonly`。
3. `lark-cli` 需要一个可写的 `~/.lark-cli/events` 目录来跑本地事件总线守护进程。
   如果它不存在且无法创建，`event consume` 会以
   `failed to start event bus daemon` 失败——插件会把这条错误写进 DSH 日志。

## 运行时产物

| 路径 | 内容 |
|---|---|
| `$DSH_HOME/feishu/state.json` | 聊天 → 会话绑定、开关状态 |
| `$DSH_HOME/feishu/staging/` | 要发出去的文件的暂存副本（`lark-cli` 只接受相对路径） |

## 架构

```
飞书 App ──► 飞书开放平台 ──► lark-cli event consume ──(stdout NDJSON)──► 插件
                                                                        │
                          sessionController.prompt  ◄───────────────────┘
                                    │
                              DSH agent 回合
                                    │
                    sessionController.follow ──► assistant/message
                                    │
         send_to_feishu 工具 ───────┴──► lark-cli im +messages-send ──► 飞书
```

- 回复不是"读终端"，而是跟随该会话的 durable 事件流，取每回合提交后的
  `assistant/message` 文本。
- 出站按聊天串行（每聊天一条 FIFO），避免飞书的顺序与限流问题。
- 人格提示段注册在 agent 自己的 scope 上（`systemPrompt.section`），所以压缩、后续回合都还在。

## 这个插件只发飞书

**约束**：`lib/` 与 `client.js` 里不得出现任何**别的渠道**的痕迹——不调用它的 API、不写它的
工具名（写进提示词等于把那个工具递给模型）、不硬编码它的插件名或工作区名。整个插件的
唯一出口是 `lark-cli im +messages-send`。

`test/smoke.mjs` 里有一项**强制检查**：扫描 `lib/*.js`、`client.js`、`package.json`、
`cordis.patch.yml`，出现 `wechat` / `微信` / `ilink` / `notify_wechat` / `send_to_wechat`
就判失败。所以这条约束不会靠自觉维持。

（`lark-cli`、`lark` 是飞书自己的名字，允许。）

### 为什么这条约束重要

一台机器上如果同时装着别的渠道插件（例如微信），它们共用同一套 DSH 会话，就会出现**串道**：

- 那个插件可能把"某个会话的输出"按**自己的**当前绑定去投递，**完全不看是谁在驱动那个会话**；
- 它的发送工具是**全局注册**的，任何会话的 agent 都看得见、都可能去调。

所以真正安全的位置是**两个渠道互不认识**。飞书这边的做法：

- 只提供自己的发送工具 `send_to_feishu`，找不到"调用者所属的绑定"就**拒发并说明**，
  绝不猜收件人（发错人比不发更糟）；
- `chatForAgent` **严格匹配**：只有调用者的会话**正是**该聊天所绑定的会话时才返回它，
  删掉了"回退到最近绑定的聊天"这类兜底；
- 人格段与每条消息的框架都写明：回复本次对话**只能**用 `send_to_feishu`，名字里带别的
  渠道的发送工具一律不要碰。

### 使用建议

想让两个渠道彻底不互相干扰，就让它们的会话待在各自的工作区：飞书新建的会话默认落在
「飞书会话」工作区（`$DSH_HOME/feishu`）。`/switch` 仍然可以接到任何会话——那是你要的能力
——但接到别的渠道工作区的会话时，那条会话的输出可能也被那个渠道投递，这属于对方插件的
路由行为，本插件不介入、也无法修改。

## 开发

```powershell
pnpm test              # = node test/smoke.mjs && node test/client.mjs
node test/smoke.mjs    # 39 项：设置存储与校验、HTTP 路由、会话状态机、工具契约
node test/client.mjs   # 4 项：按浏览器的 __ModuleLoader__ 契约加载客户端半边
```

`node --test` 在本机沙箱里会因 piped stdio 被拒（`spawn EPERM`），所以用自带的运行器。

### 改了代码怎么让它生效（实测结论）

DSH 的 Loader 会把首次 `import` 到的**字节**钉在进程里。实测下来有两条不同的规则：

- **入口文件（`lib/host.js`）在插件页关掉再打开时会被重新读取**；
- 但它 `import` 过的相对文件（例如 `./channel.js`）会命中缓存，**不会**重新读。

所以运行时是从入口**直接** import 带版本号的文件（`./runtime-vN.js`），而不是走
`channel.js` 这个壳——否则每次开关都只会重放上一版运行时（这个坑我踩了两次，日志里
能看到「开关后还是旧版本」）。

| 文件 | 角色 |
|---|---|
| `lib/host.js` | 稳定入口；`HOST_MODULE` 指向当前 `host-vN.js` |
| `lib/host-vN.js` | 宿主实现；**直接** import `runtime-vM.js` |
| `lib/channel.js` | 稳定 id，供测试与 `tools.js` 的类型注释使用 |
| `lib/runtime-vM.js` | 渠道实现（收发、会话路由、设置消费） |

改实现的流程（一条命令）：

```powershell
node scripts/bump-version.mjs     # 复制成 v(N+1)、改版本常量、同步 host→runtime 的 import、重指两个壳、删旧文件
pnpm test
# 然后在插件页把 dsh-feishu-group 关掉再打开 —— 不需要重启应用
```

**已实测**：用这条路径把 v13→…→v18 逐版加载进运行中的应用，全程没有重启，日志每次
都出现新的 `starting vN/vM`。

注意：这个脚本用 Node 自己的 UTF-8 读写；**不要**用 PowerShell 的
`Get-Content`/`Set-Content` 转写这些文件，它会按控制台代码页重新编码，把中文串弄坏
（这个坑我踩过一次）。

`test/smoke.mjs` 会检查两个壳指向的实现文件确实存在。

### 一个部署限制（实测）

`@deepseek-ai/schemastery` 只存在于应用自身的 bundle 里
（`…/app.asar/dsh/node_modules/@deepseek-ai/schemastery`），从 profile 安装的第三方插件
**解析不到**它。所以 `lib/settings.js` 不再 import 它，而是自己给出 `dsh-settings`
实际会用到的那几个成员（可调用、`toJSON()`、`dict`、`toString()`）。插件因此不含任何
`@deepseek-ai/*` 运行时依赖，装到哪里都能加载。

### 诊断

| 位置 | 内容 |
|---|---|
| `$DSH_HOME/feishu/channel.log` | 启动参数、每条入站消息、激活/提示/转发的每一步结果 |
| 飞书里发 `/diag` | 直接在手机上跑一遍激活链路并把实际错误发回来 |
| `node test/probe-cli.mjs <chatId>` | 脱离 DSH 单独验证 `lark-cli` 的 whoami 与发送 |
| `node test/inspect-session.mjs <sessionId>` | 解开会话日志（zstd 多帧），看系统提示/用户消息/回复 |

## 许可

MIT
