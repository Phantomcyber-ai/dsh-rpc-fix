# 形式化验证报告：dsh-rpc-fix（2026-12-23，0.3.1）

- 对象：`lib/index.js`（原型包装、服务解析、代理、队列、轮询、多路径安装）、与 `lib/compat.cjs` 的调用契约；`proofs/*.rs`、`tests/formal-exhaustive.mjs`、`tests/race.test.mjs`、`tools/verify-formal.mjs`
- 工具：Verus `0.2026.12.20.7c69201`（单文件验证）；Node `22.23.4` 有界穷举；DSH Desktop Electron-as-Node（读取真实 asar 内核）
- 结论：
  - **Verus 5 个文件 45 verified / 0 errors**（含 **39 个显式命名 `proof fn`**，其余为递归函数终止性证明项），证明的是整数/布尔/状态机抽象上的无限域归纳定理；
  - **有界穷举 65,254 / 65,254 项不变量检查通过（0 失败）**，直跑真实 `lib/index.js` 导出函数与真实 `lib/compat.cjs` 的 `ensureRpcChannel`；
  - **负向对照**：未修复的 `HEAD`（`0.3.0`）版本在同一套穷举下被抓出 **4,073 项失败**；
  - **真实内核回归测试 9/9 通过**：本机桌面端内核为 `@deepseek-ai/dsh-client-connection` **`0.3.0-rc.4`**，在 Electron asar 环境下实测通过。

## 0. 验证前的基线取证（为什么旧 `race.test.mjs` 是 4/8）

动手前在本机 Electron asar 环境跑原 `tests/race.test.mjs`（未改任何代码）：**4/8 通过，4 项 FAIL**。逐项拆分后发现原因有两类：

1. **测试夹具与 Cordis 4 真实语义不符（夹具过时）**：
   - 旧夹具 `cordisLikeCtx` 没有实现 `ctx.get` 方法；而本机 asar 内 `@deepseek-ai/cordis` 的 `ReflectService` 构造函数明确 `this.mixin("reflect", ["get", ...])`，`ctx.get(name)` 在真实 Cordis 中是一个 mixin 方法（注释原文：`Read a service from the store without the inject requirement`）。旧夹具把 `owner.get` 当成未声明服务抛 `cannot get property "get" without inject`。
   - 旧测试的假 `webCtx` 只有 `.webServer` 和 `.effect` 没有 `.get`，而 `0.3.0-rc.4` 内核 `register` 里调用的是 `owner.get("webServer")`，因此 `setWebCtx` 分支在假 ctx 上抛 `owner.get is not a function` 被旧 wrapper 吞进队列重试，路由数为 0。
2. **上游内核确实已改写法**：从本机 `app.asar` 只读提取的 `0.3.0-rc.4` `register` 为：
   `owner.effect(() => { const webServer = owner.get("webServer"); if (webServer === void 0) throw new Error("connection: RPC channels require a WebServer"); return webServer.register(route); }, ...)`，且在 `owner.effect` 之前先执行 `assertChannel(channel)`（`CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/`，`'/api'` 为保留字直接抛错）。

由此引出下面的真实代码缺陷（不是夹具假阳性，均被独立穷举和负向对照证实）。

## 1. 验证驱动的 4 处真实缺陷与修复

| # | 严重度 | 缺陷与后果 | 代码证据 | 修复（均在 `lib/index.js`） | 验证锚点 |
|---|---|---|---|---|---|
| 1 | P0 | **disposer 契约丢失，路由无法卸载**。直装成功硬编码 `return undefined`；排队项 flush 后 `queue` 里已无 `item`，原返回的 disposer `indexOf(item)` 得 `-1`，对宿主已挂载路由完全无效。结果：调用方卸载拿不到句柄，`dsh-compat` `ensureRpcChannel` 的 `desc.dispose()`（`if (typeof d === 'function')`）静默跳过，老接口路由/镜像泄漏到进程结束 | 旧 `wrapper` 行 218 `if (doRegister(...)) return undefined;`、行 227–230 disposer 只 splice `queue` | `doRegister` 返回宿主 disposer；直装成功原样返回该函数（非函数时回落空函数）；排队项保存 `item.dispose`，返回幂等取消函数：未落地则从队列移除，已落地则调用 `runItemDispose(item)` 真正卸载，重复调用为 no-op | G2 `returns-disposer-function` / `dispose-unmounts-route`；G3 `compat-desc-dispose-unmounts-legacy-route`、`compat-queued-dispose-after-flush-unmounts`；G4 11,719 项逐步对拍；Verus `disposer_passthrough_exact`、`dispose_after_flush_unmounts_route` |
| 2 | P0 | **effect 绑错 fiber（生命周期张冠李戴）**。`if (webCtx) original.call(thisArg, webCtx, ...)` 把原 `register` 的 owner 换成补丁插件的 `webCtx`。内核 `original` 内是 `owner.effect(...)`，于是路由 effect 挂在 `dsh-rpc-fix` 的 fiber 上：调用方插件卸载不清理路由；本补丁 fiber 重载/停止会把所有第三方插件的 RPC 路由一起拆掉 | 旧 `doRegister` 行 152–154 直接把 `webCtx` 当 owner 传给 `original` | 不再把 `webCtx` 传给 `original`。统一解析 webServer 实例 `web`，传 `withWebServer(owner, web)`（owner 仍是调用方 ctx），代理把 `effect` 等非特殊方法 `.bind(target)` 到调用方 owner | G2 `effect-on-caller-owner`（3 代内核写法 × 4 种来源 × 2 调用入口）；`race.test.mjs` 真实内核断言 `caller.__effects` 增加而 `webCtx` 不承担 effect；Verus `effect_owner_is_always_caller` |
| 3 | P1 | **代理只认属性 `webServer`，不认 `get('webServer')`**。`withWebServer` 只拦 `prop === 'webServer'`，对 `'get'` 走 `value.bind(target)` 原样绑定到底层 ctx，代理覆盖被绕过；简单 scope 对象（无 `.get`）直接 TypeError。在 `0.3.0-rc.4` 的 `owner.get("webServer")` 内核路径上会错位 | 旧 `withWebServer` 行 94–103 | `withWebServer` 显式拦截 `prop === 'get'`，`name === 'webServer'` 返回传入 `webServer`，其余名字透传 `target.get(name, ...rest)`；`reflectGet` 改为遇到 `undefined` 或 throw 继续回落（`reflect.get` → `ctx.get` → 属性直读），支持无 `reflect` 的简单 scope 对象 | G1 27 组 `reflect.get / get / 属性`（值/undefined/throw）矩阵 + 16 组四级优先级组合；G2 `legacy`/`modern`/`both` 三种内核写法对拍 |
| 4 | P1 | **webServer 可见后的确定性错误被吞进队列，骗过 `dsh-compat` 降级/重试**。旧 wrapper 对所有 throw 一律 catch 后入队并返回 disposer。`/api` 保留通道、非法 channel、重复路由、`INACTIVE_EFFECT` 等错误被吞掉 → 调用方收到「成功 disposer」，而路由永远落不了地，后台每 100ms 重试直到 5 分钟超时。尤其 `dsh-compat.ensureRpcChannel` 是靠 `try { rpc.handle(...) } catch { legacyMirror = 'retry' }` 感知失败的，吞错会让它把 `rpc:<channel>` 记进 `transports` 却不触发重试 | 旧 `wrapper` 行 219–225 `catch (err) { log(...) }` 后继续 push 队列 | `doRegister` 只在解析不到 `web` 时返回 `null`（进入排队，不调用 `original`、不抛错）；一旦 `web` 可见，`original` 同步抛错记录日志后原样 `throw err`；后台 `flushQueue` 仍逐条 try/catch 并保留失败项做有界重试，不往定时器外抛异常 | G3 `invalid-or-dup-throws` / `invalid-or-dup-not-queued`（2 写法 × 4 坏通道）与真实 `ensureRpcChannel` 重复路由测试（`attempts` 记录 `connection.rpc.handle`）；Verus `deterministic_error_surfaced`、`queue_only_when_unavailable` |

**关于同步抛错的回滚安全性（不重试污染的补充依据）**：读 asar 内 Cordis `Fiber.effect` 源码确认，执行体 `execute` 同步抛错时 `Fiber.effect` 进入 `catch` 分支执行 `finalizeDisposal(dispose)` 清理已收集 disposable 后再向上 rethrow；返回的 `wrapper` 本身是函数句柄。因此内核 `register` 的同步抛错语义干净，且返回 disposer 恒为函数——这两条已作为模型前提显式写进 `proofs/item_lifecycle.rs` 注释与不变量。

### 测试基础设施的小改动（非行为变更）

- 新增 `DSH_RPC_FIX_SILENT=1` 环境开关：设置时 `log()` 直接返回，默认不设时日志行为与原版完全一致（穷举测试用它避免数万次同步 `appendFileSync`）。
- `tests/formal-exhaustive.mjs` 内对数千个全新 prototype 调 `installPatch` 时，临时打桩 `compat.writeReport`（并在 G7 单独真实调用一次验证隔离临时目录内的报告落盘）。原因：原实现每次 `installPatch` 会把 `localCompat.records()` 全量序列化合并写盘，单进程连建数千原型时 `_records` 累加导致 **O(n²)** 磁盘开销，穷举耗时曾高达 81 秒；打桩并配 `compat.clearRecords()` 后整套穷举 **0.25 秒**完成。生产进程每个原型只装一次补丁，无此问题，生产代码未因此改动。

## 2. 分层验证分工

| 层次 | 手段 | 覆盖 | 强度 |
|---|---|---|---|
| 解析优先级、`reflectGet` 回退、代理属性/`get` 一致性、直装分派与 disposer/抛错契约、单条目取消与 flush 生命周期、多路径安装幂等、轮询停止条件 | Verus `proofs/*.rs` | 任意整数/布尔/序列输入（无限域） | 模型语义下归纳定理成立 |
| 真实 `lib/index.js`（wrapper、queue、flushQueue、poll、apply、installPatch）与真实 `lib/compat.cjs` 联动 | `tests/formal-exhaustive.mjs`（普通 Node，0.25s） | 8 组系统枚举/有界序列穷举，共 65,254 项不变量检查 | 有界域内无反例，直接绑定真实 JS |
| 真实内核类与 Cordis loader 环境 | `tests/race.test.mjs`（Electron-as-Node 读 `app.asar`） | 本机已安装 `dsh-client-connection@0.3.0-rc.4` 上 9 项端到端断言 | 真机内核类实测通过 |

## 3. Verus 定理清单（45 verified, 0 errors；39 个显式 `proof fn`）

> 注：Verus 输出的 `verified` 计数还包含递归 `spec fn` 的终止性自动证明项（如 `cancel_many`、`run_installs`、`run`），因此比显式 `proof fn` 数（39）多 6。

### `proofs/resolution.rs`（10 verified / 10 `proof fn`）
- `reflect_first_wins` / `reflect_undefined_falls_through_to_get` / `methods_missing_fallthrough_to_property`：`reflect.get` → `ctx.get` → 属性直读的三级优先级与 `undefined`/throw 回落
- `reflect_none_iff_all_zero` / `reflect_never_invents_handle`：三路皆无才为 0、结果必来自输入源之一
- `resolve_owner_priority` / `resolve_total_when_any_source_available` / `resolve_none_iff_all_sources_absent`：四级来源 `owner → cached → webCtx → root` 的优先级、有源必得、全空才空（早到 `webServer` 不丢）
- `property_and_get_agree` / `non_web_get_passthrough`：`proxy.webServer` 与 `proxy.get('webServer')` 恒一致；非 webServer 的 `get(name)` 不被篡改

### `proofs/dispatch.rs`（7 verified / 7 `proof fn`）
- `unavailable_queues_without_host_call` / `queue_only_when_unavailable`：`kind == 0`（排队）⟺ `web == 0`，且未就绪时不调用宿主、不抛错
- `disposer_passthrough_exact` / `registered_handle_nonzero_when_host_has_disposer`：直装成功返回的 disposer 句柄与宿主返回句柄严格相等（针对旧 `return undefined` 回归）
- `deterministic_error_surfaced`：web 可见且宿主抛错 → `kind == 2` 上抛给调用方、绝不入队
- `dispatch_outcomes_partition` / `effect_owner_is_always_caller`：三种结果分类完备（kind ≤ 2）；无论 web 来自哪一层来源，effect 目标恒为 `caller_owner`

### `proofs/item_lifecycle.rs`（13 verified / 9 `proof fn`）
模型 `Item { queued, cancelled, mounted, host_dispose, dispose_calls }` 与不变量 `item_inv`：`mounted ⟺ host_dispose`（内核 `register` 返回 `owner.effect` 函数句柄）、`host_dispose ⇒ dispose_calls == 0`、`dispose_calls ≤ 1`、`cancelled ⇒ (!queued && !mounted && !host_dispose)`、`queued ⇒ (!mounted && !host_dispose && dispose_calls == 0)`。
- `fresh_item_inv`：初始排队项满足不变量
- `cancel_removes_from_queue_and_unmounts`：排队期取消即从队列摘除且不挂载
- `cancel_many_cancelled_noop`（辅助）+ `cancel_idempotent_all_n`：任意有限次重复取消，宿主 disposer 调用次数 ≤ 1 且永不再入队（无界 n 归纳）
- `cancelled_item_never_mounts_on_flush`：flush 前已取消的项不会被 flush 挂载或重入队（无僵尸路由）
- `dispose_after_flush_unmounts_route`：落地后调用之前返回的 disposer 会真实卸载路由且幂等（针对旧 `indexOf` 找不到项的回归）
- `transient_failure_retains_for_retry`：暂时不可用或瞬时抛错的未取消项保留在队列重试，状态不破坏
- `reentrant_cancel_leaves_no_ghost_route`：`original()` 执行期间发生重入取消时，落地的新路由被立即卸载、不留幽灵路由
- `flush_preserves_item_inv`：所有分支（取消跳过/无 web/抛错重试/成功/重入取消）后不变量均保持

### `proofs/install.rs`（7 verified / 6 `proof fn`）
- `null_proto_never_installs` / `first_install_wraps_once` / `already_patched_never_double_wrapped` / `already_branch_is_identity`：`installPatch` 各分支顺序与幂等（不二次包装、不替换原 state）
- `multi_install_at_most_one_wrap`：任意多条安装路径（module-eval / apply-sync / inject-callback）任意交错序列下，同一原型最多包装一次（`wrap_count ≤ 1` 归纳保持）
- `state_identity_stable_across_interleavings`：一旦绑定非零 `state_id`，任意后续安装序列都不改变该状态对象身份

### `proofs/poll.rs`（8 verified / 7 `proof fn`）
不变量 `poll_inv`：`timer_active ⟺ timer_handle != 0`、`!timer_active ⇒ (queue_len == 0 || expired)`、`timer_active ⇒ !expired`。
- `init_inv` / `step_preserves_inv` / `run_preserves_inv`：初始成立，任意有限合法事件序列（入队、排空、取消一个、tick/超时）后归纳保持（无界轨迹长度）
- `start_timer_idempotent_handle`：timer 已活跃时重复 `startPoll` 不新建句柄（不并发跑多个 `setInterval`）
- `no_silent_queue_abandonment`（核心安全定理）：从初始状态出发的任意事件轨迹中，只要队列非空且定时器停了，**只可能是 `expired` 超时放弃**，绝不会因其他原因静默停表丢弃队列项
- `timeout_preserves_items` / `drain_stops_timer`：超时停止不清空队列（后续 `setWebCtx` 仍可补投）；排空队列必停表清句柄

## 4. 有界穷举与负向对照（真实 JS）

### 4.1 修复后分组结果（65,254 / 65,254 通过，0.25s）

| 组 | 检查项数 | 覆盖内容 |
|---|---:|---|
| G1 `reflect-and-resolve` | 89 | 27 种 `reflect.get/get/属性`（值/undefined/抛错）回退矩阵 + 16 种四级来源优先级（含 `webServerInstance` 缓存播种），核对落地实例、队列长度与 disposer |
| G2 `proxy-effect-disposer` | 170 | 3 种内核 `register` 写法（`.webServer` / `.get('webServer')` / 双断言）× 4 种 web 来源（owner reflect、webCtx、rootCtx、owner 纯属性）× 直调/走 `rpc.handle` getter；核对落地实例、队列空、返回函数 disposer、`effect` 归属调用方 ctx、dispose/重复 dispose；另测非 web `get` 透传与 `in` 操作符 |
| G3 `compat-contract` | 24 | 2 种写法 × 4 种非法/重复通道直装上抛且不排队；直接调用真实 `compat.ensureRpcChannel` 测三种联动：直装后 `desc.dispose()` 真卸载、先排队→落地→`desc.dispose()` 真卸载、重复路径被 `attempts` 捕获进入重试（fake timers 推进重试） |
| G4 `queue-lifecycle-sequences` | 11,719 | 5 个动作（调用、切换 owner 可见 web、手动 flush、取消首项两次、取消末项两次）长度 0..4 全穷举（781 条轨迹，legacy/modern 交替共 1,562 个实例）；每一步用独立 oracle 核对 `state.queue.length`、宿主活跃路由数、累计 `flushed` 计数，并建模 `webServerInstance` 一旦缓存即常驻的语义 |
| G5 `retry-and-cancellation-timing` | 963 | 排队项失败掩码 × 取消掩码组合（1..4 项有界枚举）：flush 首轮部分成功/部分瞬态失败/取消跳过 → 后续轮次精确重试成功；核对最终活跃路由集合恰等于未取消集合、队列与定时器清空、全部 dispose 后 0 残留；另测 `original()` 尚未返回时的重入取消立即卸载且宿主 disposer 恰调用 1 次 |
| G6 `poll-timer-traces` | 51,882 | 4 类事件（入队、取消队尾未出队项、未到期 tick、跨 deadline tick）长度 0..5 轨迹（1,365 条前缀），每条测「不排空」与「末尾 `setWebCtx` 排空」两种收尾（共 2,730 条轨迹）。JS 可观察的活跃 interval 数与 `state.queue.length` 与 `poll.rs` 同构 oracle 逐事件相等，并验证「非超时不停表丢队列」不变量与排空时落地路由数 |
| G7 `apply-buffering-and-install` | 58 | `connection` 同步可见/不可见 × `webServer` 回调先/后（`legacy`/`modern` 两种原型）下 `apply` 的缓冲补投、回调返回 `undefined`、补投后 disposer 可用；两原型 state/队列隔离；`installPatch(null/undefined/非函数 register)` 边界；4 路径幂等共享同一 state、原实现只调一次；`__DSH_RPC_FIX__` 全局标记；隔离临时目录内真实 `writeReport` 落盘一次 |
| G8 `verus-spec-truth-tables` | 349 | 把 `resolution.rs`/`dispatch.rs` 纯函数 spec 写成 JS，在输入域 `0..3` 上逐点核对定理式真值性质 |
| **合计** | **65,254** | **0 failed** |

### 4.2 负向对照（把修复前提交 `git show b164d7a:lib/index.js` 喂进同一脚本；当时工作区未提交，HEAD 即 `b164d7a`）

由 `node tools/verify-formal.mjs --negative` 自动写入 `lib/.formal-negative-<pid>.mjs`（保证 `./compat.cjs` 相对路径可解析）并在 `finally` 删除。结果：**4,073 项失败，进程退出码 1**（预期如此；外层脚本判定负向对照 PASS）。

| 组 | 旧版检查项数 | 旧版失败数 | 修复后失败数 |
|---|---:|---:|---:|
| G1 | 89 | 31 | 0 |
| G2 | 154 | 52 | 0 |
| G3 | 24 | 19 | 0 |
| G4 | 11,719 | 173 | 0 |
| G5 | 963 | 242 | 0 |
| G6 | 51,882 | 3,548 | 0 |
| G7 | 54 | 8 | 0 |
| G8（纯 spec 真值表，不测旧 JS） | 349 | 0 | 0 |
| **合计** | **65,232** | **4,073** | **0 / 65,254** |

旧版总检查数比新版少 20 项（G2 少 16、G7 少 4）的原因本身是旧版缺陷的体现：旧版直装返回 `undefined` 而非函数，测试里 `if (typeof dispose === 'function') { ... }` 内的后续 dispose 断言分支没有进入（新版进入并执行通过）。

## 5. 隔离措施（不污染本机环境）

- 穷举脚本在动态 `import('../lib/index.js')` **之前**把 `os.tmpdir()`、`process.env.TEMP/TMP`、`DSH_RPC_FIX_LOG` 全部指向 `fs.mkdtempSync` 自建临时目录，`DSH_RPC_FIX_SILENT=1`；结束或异常时恢复 `os.tmpdir`、环境变量、`__DSH_RPC_FIX__`、`compat.writeReport`、全部真实定时器与 `Date.now`，并删除临时目录。
- `setInterval`/`clearInterval`/`setTimeout`/`clearTimeout`/`Date.now` 全部替换为可控 fake 时钟，测试期间不创建任何真实定时器、不睡眠等待；`POLL_MAX_MS` 通过推进 `fakeNow` 触发。
- 每组/每条轨迹用全新 prototype 对象安装补丁，不修改宿主进程内真实的 `HostConnectionService.prototype`（普通 Node 也根本没加载内核模块）。只有 `tests/race.test.mjs` 在 Electron 子进程里临时包装真实内核原型，子进程退出即消失。
- 未触碰 `%TEMP%\dsh-compat-report.json` 真实报告或真实 `dsh-rpc-fix.log`。

## 6. 局限与未覆盖边界（如实标注）

1. **Verus 证明的是模型而非 JS 字节码**：字符串、Proxy、JS 对象与异常被抽象为非负整数句柄与布尔标志；JS 实现的一致性由 65,254 项有界穷举（在有限组合域内）和 9 项真实内核测试绑定，不是对 V8 执行语义的机器证明。
2. **单线程 run-to-completion 假设**：只建模了显式重入点（`original` 执行回调时同步调用 disposer，即 `cancelled_during_call`），不建模多线程抢占。
3. **多 isolate 并存多个不同 `webServer` 实例的边缘情形**：`resolveWebServer` 顺序为 `owner` 解析 → `webServerInstance` 缓存 → `webCtx` 服务 → `rootCtx`，且一旦 `webServerInstance` 缓存过某实例就会常驻。普通桌面宿主只有一个根 `webServer` 时完全适用；若第三方同时做 `isolate('webServer', labelA/B)` 并活跃提供两个不同 `webServer` 实例，缓存回退档可能拿到另一 realm 的实例（G4 已对单实例缓存语义建模验证）。调用方 `owner` 自身能解析到 `webServer` 时优先用调用方的，缓解大部分情况。
4. **模块级 `rootCtx` 单例**：多次调用 `apply(ctx)` 会覆盖模块级 `rootCtx`，所有 state 共享它。Cordis 正常加载中本插件在每个 profile 进程只 `apply` 一次；穷举覆盖了多原型 state/queue 独立，未证明两个并发插件实例持有冲突 `rootCtx` 的情形。
5. **内核未证明部分**：Cordis loader 的 `cordis.patch.yml` 插值与 bundle 求值顺序、`webServer` 服务自身在真实网络栈中的 `register` 实现、`app.asar` 打包/热重载后的模块实例是否唯一，属于运行时/宿主层行为，未在本轮形式化模型内证明。
6. **未部署到运行 profile**：本轮只改源码仓库 `<repo-root>`（vendored `lib/compat.cjs` 一字未动，其源哈希 `606866bf…` 与 `dsh-compat/lib/local.cjs` 一致），**没有**执行任何 `--deploy` 或改写 `<DSH_HOME>` 等运行目录；要让运行中的 DSH 用上 0.3.1 需另行同步/部署并重启宿主。

## 7. 复跑

```bash
cd <workspace>/dsh-rpc-fix

# 一键：Verus 5 文件 + 有界穷举 65,254 项（约数秒）
node tools/verify-formal.mjs

# 一键 + 负向对照（默认对照固定的修复前提交 b164d7a:lib/index.js，提交 0.3.1 后依然可复现）
node tools/verify-formal.mjs --negative
# 也可指定其它旧提交/分支（不带 ":path" 时自动补 :lib/index.js）：
node tools/verify-formal.mjs --negative --neg-ref=b164d7a

# 单独跑穷举（不写 last-formal.json 可用环境变量 RPC_FIX_FORMAL_REPORT=-）
node tests/formal-exhaustive.mjs

# 单独跑 Verus 单文件
"verus" proofs/resolution.rs --triggers-mode silent
"verus" proofs/dispatch.rs --triggers-mode silent
"verus" proofs/item_lifecycle.rs --triggers-mode silent
"verus" proofs/install.rs --triggers-mode silent
"verus" proofs/poll.rs --triggers-mode silent

# 真实内核 Electron asar 回归（9/9）
pwsh -File ../dsh-compat/tools/run-node.ps1 tests/race.test.mjs
```

> 复现负向对照的稳定基线：修复前 `lib/index.js` 的 blob 即提交 `b164d7a`（或 `f95cb21`，两者 `lib/index.js` 完全一致，SHA-256 为 `4e4d6250a2e3afc96d1da5ba25bd7affc49d1ed8d39671a484d367e2ad779e3b`）。提交 0.3.1 后请用：
> `node tools/verify-formal.mjs --negative --neg-ref=b164d7a`
