# dsh-rpc-fix — host Connection RPC 通道注册修复补丁

> 一句话：修复 `HostConnectionService#register` 在 `webServer` 尚未可见时直接必炸的问题（dsh 0.1.5-rc.x 回归；0.3.x 改为 `owner.get('webServer')` 后仍作排队兜底），并作为 `dsh-compat` 兼容层的「老接口档」保活者。

## 简介

第三方插件注册 RPC 通道依赖 `HostConnectionService#register`，但它在启动早期常拿不到 `webServer`（0.1.5-rc.x 回归），且安装时机与其它插件存在竞争窗口。本插件在运行期包一层 `register`：webServer 不可见就排队、可见后自动落地，同时保留调用方的 effect 归属与 disposer；不修改内核文件，也不 patch 别人的 loader 行。

**核心能力**
- **单层运行期包装**：webServer 三级来源（inject 到的 webServer 作用域 / root ctx 上 `reflect.get` / owner 上 `reflect.get`）；拿不到就排队，服务出现后自动 flush，不抛错。
- **提前安装消窗口**：安装点前移到模块求值期（动态 import 连接模块）+ apply 同步期，inject 回调继续兜底；早到的 webServer 作用域做缓冲投递（v3 改动）。
- **生命周期正确（v0.3.1）**：disposer 原样透传、`owner.effect` 绑定调用方 ctx（调用方卸载即清路由）、`owner.webServer` 与 `owner.get('webServer')` 双写法代理、webServer 已可见时的确定性错误照实上抛。
- **兼容层保活**：在统一报告 `%TEMP%\dsh-compat-report.json` 记一条「老接口已被补丁保活」；新插件优先走 `connection.fetch.register`，本补丁只兜底。
- **诊断**：成功安装写 `globalThis.__DSH_RPC_FIX__` 标记；日志 `os.tmpdir()/dsh-rpc-fix.log`（设 `DSH_RPC_FIX_SILENT=1` 可关闭）。

**兼容性**：`dsh.engines.dsh >= 0.1.5-rc.1`；覆盖 dsh 0.1.5-rc.x 的 `owner.webServer` 回归与 0.3.0-rc.x 的 `owner.get('webServer')` 写法；`tests/race.test.mjs` 在真实内核 0.3.0-rc.4 上 9/9 通过，形式化验证 45 verified / 0 errors + 有界穷举 65,254 项。

## 原理（运行期单层包装）

包一层 `HostConnectionService.prototype.register`：webServer 三级来源（inject 到的 webServer
作用域 / root ctx 上 `reflect.get` / owner 上 `reflect.get`），**拿不到就排队**、服务出现后自动
flush，不抛错。补丁后写 `globalThis.__DSH_RPC_FIX__` 标记，并把「老接口已被补丁保活」记进统一
报告 `%TEMP%\dsh-compat-report.json`。新插件优先走新接口 `connection.fetch.register`，老接口
`connection.rpc.handle` 档由本补丁兜底。诊断日志：`os.tmpdir()/dsh-rpc-fix.log`。

**安装时机（v3 的关键改动）**：v2 只在 `ctx.inject(['connection'], cb)` 回调里装补丁，
而该回调与**别的插件**的同类回调谁先谁后不由 bundle 顺序保证 —— 2026-09-29 13:20 那次启动，
本插件 `apply complete` 在 13:20:18、`patch ready` 迟到 13:20:28（相差 9.5 秒），
`dsh-wsl-panel` 正好落在这段窗口里调用 `rpc.handle`，被未打补丁的原型打回
（`cannot get property "webServer" without inject`）。v3 把安装前移到两处更早的位置，
任一处成功即不存在窗口：

1. **模块求值期**：`await import('@deepseek-ai/dsh-client-connection')` 取到
   `HostConnectionService` 原型直接包一层。此刻排在后面的 bundle（free-search /
   skill-manager / mnemon / wsl-panel / token-budget）连模块都还没加载，不可能抢先调用；
2. **apply 同步期**：`ctx.reflect.get('connection')` 若已就绪就立刻装。

inject 回调继续保留（覆盖 ① 解析失败与「服务晚就绪」两种情形）。同时修掉 v2 的一个真 bug：
`webServer` 作用域常常比补丁状态先到，旧代码会把它丢掉（表现为永远退化到 reflect/轮询档）；
现在缓冲 + 投递。⚠️ 路径 ① 的动态 import 在**没有 DSH loader 解析钩子**的环境里会
`Cannot find package`（实测裸 Electron 进程即如此），所以 inject 回调与排队兜底不能省。

**窗口没消干净的残留症状（可接受）**：若 ① ② 都没赶上，调用方首选 `rpc.handle` 会被打回，
但 `dsh-compat` 会立刻退到 `connection.fetch.register` —— 功能不受损，只是降级档被记进报告
（`attempts=[…webServer…]`）。这是兼容层按设计工作，不是故障。

## ❌ 为什么不去改 loader 层（2026-09-29 事故，勿重犯）

曾试过"根治"：在本包的 `cordis.patch.yml` 里给 `connection` 行补 inject
（`- id: connection` + `inject: [credentials, webServer]`，思路来自 dsh-mnemon ≤0.5.13）。
**结果应用直接起不来**，host 启动报：

```
dsh: startup failed: 1 required plugin did not activate
Failed plugins (1):
  connection (required) @deepseek-ai/dsh-client-connection
    Error: cannot get property "webRuntime" without inject
        at cordis-plugin-loader/lib/index.js:233  (interpolate)
        → Loader.ctx.on.global (:608)
Plugins waiting for services (5):
  session-log-download / open-in-app / file-upload  → connection
  session-controller → fileUploads
  ui-deliverables → connection, sessionController
```

取证：`%APPDATA%\@deepseek-ai\dsh-desktop\logs\crash-<ts>-host.log`。点 Restart 也无效，
只能回滚本行。**教训**：loader 层按 id 的 patch **不是"只追加 inject"** —— 它会走该行的
`interpolate` 路径、在同一 ctx 上求值该行的既有表达式，于是改 inject 就改变了该行的解析
上下文（这里 `webRuntime` 解析不到就抛，且失败被算作"required plugin did not activate"，
是**启动级**失败而非降级）。

⇒ **保险层不碰别人的行**。要根治只能由内核 / 行所属包自己声明；第三方插件只做运行期包装，
并且必须假设"窗口可能仍在"，靠 compat 的降级链兜住功能。

**不做的事**：不改内核文件、不动 `dsh.profile.bundles` 之外的 profile 配置、不 patch 别人的 entry。

## 注册契约与生命周期保证（0.3.1 起）

- **disposer 透传**：webServer 已可见、直装成功时原样返回内核 `owner.effect(...)` 的 disposer；
  排队后才落地的注册，调用方手里那个 disposer 在落地后依然能真正卸载路由（重复调用幂等）。
- **effect 归属调用方**：不再把 `webCtx` 整体塞给原 `register`，而是把解析到的 webServer 实例
  通过 `withWebServer(owner, web)` 代理注入调用方 owner —— `owner.effect` 绑定在**调用方 ctx**
  上，调用方插件卸载即自动清路由，不挂在 `dsh-rpc-fix` 自己身上。
- **双写法代理**：同时兼容 `owner.webServer`（0.1.5）与 `owner.get('webServer')`（0.3.0-rc.x）。
  实测当前桌面内核 `0.3.0-rc.4` 上游已改为 `owner.get('webServer')`（Cordis `ctx.get` 本身绕过
  inject 声明），上游在无 `webServer` 服务时抛 `connection: RPC channels require a WebServer`；
  本补丁在其不可见时改为排队、可见后落地，上游已修的内核上也不破坏原行为。
- **失败诚实上抛**：仅「解析不到 webServer」才排队。webServer 已可见时 `original` 同步抛错
  （如 `/api` 保留通道、非法 channel、重复路由）原样抛给调用方，保证 `dsh-compat` 的
  `ensureRpcChannel` 能靠 try/catch 记录 `attempts` 并走有界重试/降级；后台 flush 的重试仍逐条隔离、不抛进定时器。
- 诊断日志开关：默认写 `os.tmpdir()/dsh-rpc-fix.log`；设 `DSH_RPC_FIX_SILENT=1` 可关闭日志落盘。

## 测试与形式化验证

一键跑 Verus 证明 + 有界穷举（普通 Node 即可，约数秒）：

```
node tools/verify-formal.mjs               # Verus 5 文件 + 65,254 项穷举检查
node tools/verify-formal.mjs --negative    # 追加负向对照：修复前基线 b164d7a 实现被抓出 4,073 项失败
```

也可分别跑：

```
node tests/formal-exhaustive.mjs           # 有界穷举（65,254 项不变量检查，直跑真实 JS）
pwsh -File ../dsh-compat/tools/run-node.ps1 tests/race.test.mjs
```

`tests/race.test.mjs` 需读取 asar 内核，故用桌面端 Electron-as-Node 跑（普通 Node 读不到 asar 会
明确打印 `SKIP` 并退出 0）。当前在真实内核 `0.3.0-rc.4` 上 **9/9 通过**，覆盖：原实现未就绪抛错、
排队与幂等安装、`setWebCtx` 补投与 effect 归属调用方、排队后 disposer 卸载、直装 disposer 透传、
`/api` 确定性错误上抛不入队、`webServer` 先于 `connection` 回调的作用域缓冲与回调返回 `undefined`。

定理清单、缺陷证据、负向对照与模型局限见 [`docs/formal-verification.md`](docs/formal-verification.md)。

## 变更记录

| 版本 | 日期 | 说明 |
|------|------|------|
| 0.3.1 | 2026-12-23 | **形式化验证与生命周期修复**（Verus 45 verified/0 errors + 有界穷举 65,254/65,254 + 真实内核 Electron 测试 9/9）：修直装 `return undefined` 与排队落地后 disposer 失效（原 disposer 无法卸载路由）；修把 `original` owner 换成补丁 `webCtx` 导致 effect 绑错 fiber；代理补 `get('webServer')`（兼容 0.3.0-rc.x）；webServer 可见后的确定性错误改为同步抛回不静默排队（修 `dsh-compat` 误判挂载）；补 `proofs/*.rs`、`tests/formal-exhaustive.mjs`、`tools/verify-formal.mjs`、`docs/formal-verification.md` 与 `DSH_RPC_FIX_SILENT=1` 日志开关；更新 `race.test.mjs` 适配真实 Cordis `get` 语义与 0.3.0-rc.4 内核。 |
| 0.3.0 | 2026-09-29 | **修启动竞态**：运行期安装点从「inject 回调」前移到「模块求值期 + apply 同步期」双路径（实测窗口达 9.5s，wsl-panel 每次都中招）；修 v2 丢失早到 webServer 作用域的 bug；补 `tests/race.test.mjs`（8 例）。⛔ 同版本曾试过 loader 层"根治"（给 connection 行补 inject）→ **应用起不来**（`cannot get property "webRuntime" without inject`，启动级失败），已回滚并在本 README 留事故记录。行为契约不变：老接口保活、新接口优先、上游修好后无害。 |
| 0.2.1 | 2026-09-26 | 插件页简介按行呈现：新增 `locale/en+zh.json`（`meta.title`/`meta.description`）经 exports 供内核 `readPluginMeta` 读取；description 精简回一段话（变更史归本 README 与 git）；补建本 README。 |
| 0.2.0 | 2026-09-22 | 接入 dsh-compat —— 成为兼容层的「老接口档」保证者（打补丁 + 写 globalThis 标记 + 记统一报告），补丁逻辑本身未改。 |
| 0.1.x | 2026-09 | 初版 queue + poll 修复，逐版见 git 历史。 |

## 许可

本项目采用 **MITNC-1.1（MIT + No Capture License）**，详见 `LICENSE`；属 source-available 自定义许可（非 OSI 认证开源许可），GitHub 显示为 Other，`package.json` 按 npm 规范标 `SEE LICENSE IN LICENSE`。
