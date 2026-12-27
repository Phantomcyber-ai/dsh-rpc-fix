/**
 * dsh-rpc-fix — host-only runtime patch.
 *
 * Problem (dsh 0.1.5-rc.1 起，0.2.0-rc.2 仍在):
 *   @deepseek-ai/dsh-client-connection exposes `connection.rpc.handle(channel, handler)`.
 *   内核实现（HostConnectionService）是：
 *
 *     get rpc() { const owner = this.ctx; return { handle: (channel, handler) => this.register(owner, channel, handler) }; }
 *     register(owner, channel, handler) { ... return owner.effect(() => owner.webServer.register(route), ...); }
 *
 *   `owner` 是 Connection 服务**自己的** ctx，其插件只声明 `inject = ["credentials"]`
 *   —— 从不声明 `webServer`。Cordis 的 Context 是 Proxy，读取未声明服务即抛，
 *   于是任何第三方插件调 `connection.rpc.handle(...)` 都会死在：
 *
 *     Error: cannot get property "webServer" without inject
 *
 *   内置 row 不受影响（走 typert / fetch 路由），受害的只有外挂插件
 *   （dsh-mnemon、dsh-token-budget、dsh-skill-manager、dsh-wsl-panel）。
 *
 * Fix v2 (queue + poll):
 *   Wrap `HostConnectionService.prototype.register`，webServer 三级来源
 *   （本插件 inject 到的 webServer ctx / owner 上 reflect.get / root ctx 轮询），
 *   拿不到就排队，等服务出现后自动 flush。
 *
 * Fix v3 (race-free installation — 2026-09-29):
 *   v2 的安装点在 `ctx.inject(['connection'], cb)` 回调里。这个回调与**别的插件**
 *   的同类回调谁先谁后**不由 bundle 顺序保证**：实测 2026-09-29 13:20 那次启动，
 *   rpc-fix `apply complete` 在 13:20:18，而 `patch ready` 迟到 13:20:28
 *   （相差 9.5s），dsh-wsl-panel 正好落在这段窗口里调 rpc.handle，被未打补丁的
 *   原型打回。同日早些时候（mnemon 被兼容性闸门拒绝、无人补 connection 的
 *   inject 时）同一窗口也让 wsl-panel 每次都失败。
 *   v3 把安装动作前移到**两处更早的位置**，任一处成功即不存在窗口：
 *     1. 模块求值期：`await import('@deepseek-ai/dsh-client-connection')` 取到
 *        HostConnectionService 原型，直接包一层 —— 此时排在后面的 bundle
 *        （free-search / skill-manager / mnemon / wsl-panel / token-budget）
 *        连模块都还没加载，不可能先调用；
 *     2. apply 同步期：`ctx.reflect.get('connection')` 若此刻已就绪就立刻装。
 *   inject 回调保留（覆盖服务晚就绪的老内核），并修掉 v2 的一个真 bug：
 *   `webServer` 作用域常常比 setter 先到，旧代码会把它丢掉（表现为永远走
 *   reflect/轮询档）；现在改为缓冲 + 补投。
 *   上游修好后三条路径都无害 —— 打补丁只是把原实现包一层。
 *
 * Fix v3.1 (formal-verification hardening — 2026-12-23):
 *   形式化验证 + 有界穷举发现并修复 4 处契约缺陷（详见 docs/formal-verification.md）：
 *     1. disposer 透传与生命周期：直装成功不再 `return undefined`，而是原样返回宿主的
 *        disposer；排队项 flush 落地后调用先前返回的 disposer 也会卸载真实路由（幂等）。
 *     2. effect 归属：不再把 `original` 的 owner 换成补丁自己的 `webCtx`，统一传
 *        `withWebServer(owner, web)` —— `owner.effect` 绑定回调用方 ctx，路由随调用方
 *        插件卸载而清理，不随本补丁 fiber 存亡。
 *     3. 双写法兼容：代理同时覆盖 `owner.webServer`（0.1.5）与 `owner.get('webServer')`
 *        （0.3.0-rc.x），非 webServer 的 `get(name)` 原样透传。
 *     4. 确定性错误上抛：仅在解析不到 webServer 时排队；webServer 已可见而 `original`
 *        同步抛错（非法/保留通道、重复路由、INACTIVE_EFFECT）原样抛回给调用方，
 *        让 dsh-compat 的 try/catch 降级与有界重试能感知失败（后台 flush 仍逐条有界重试）。
 *   诊断开关：设 `DSH_RPC_FIX_SILENT=1` 可关闭诊断日志落盘（默认不启用，即日志照常落盘）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// dsh-compat vendored 副本（单一事实源 dsh-compat/lib/local.cjs）：
// 本插件是「老接口可用」的保证者，兼容层负责把「老接口目前是否需要本补丁」记进统一报告。
import localCompat from './compat.cjs';

const name = 'dsh-rpc-fix';
const PLUGIN_VERSION = '0.3.1';
const LOG_PATH = process.env.DSH_RPC_FIX_LOG || path.join(os.tmpdir(), 'dsh-rpc-fix.log');
const PATCH_FLAG = Symbol.for('dsh-rpc-fix.patched');
const STATE_FLAG = Symbol.for('dsh-rpc-fix.state');
const CONNECTION_SPECIFIER = '@deepseek-ai/dsh-client-connection';
const POLL_MS = 100;
const POLL_MAX_MS = 5 * 60 * 1000;

/** Append one diagnostic line; logging must never break startup. */
function log(line) {
  if (process.env.DSH_RPC_FIX_SILENT === '1') return;
  try {
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* ignore */
  }
}

/** Look up a service without the inject requirement. */
function reflectGet(ctxLike, service) {
  try {
    const reflect = ctxLike?.reflect;
    if (typeof reflect?.get === 'function') {
      const v = reflect.get(service);
      if (v !== undefined) return v;
    }
  } catch {
    /* fallthrough */
  }
  try {
    if (typeof ctxLike?.get === 'function') {
      const v = ctxLike.get(service);
      if (v !== undefined) return v;
    }
  } catch {
    /* fallthrough */
  }
  try {
    return ctxLike?.[service];
  } catch {
    /* fallthrough */
  }
  return undefined;
}

/** This plugin's root context; filled by apply() and read lazily by the poll. */
let rootCtx = null;

/**
 * An owner stand-in: same context, but `webServer` always resolves — both via the
 * property `owner.webServer` (0.1.5) and via `owner.get('webServer')` (0.3.0-rc.x).
 * Methods are bound to the real owner context so `owner.effect` (and route cleanup)
 * stays on the CALLER's fiber rather than this plugin's `webCtx`.
 */
function withWebServer(owner, webServer) {
  return new Proxy(owner, {
    get(target, prop) {
      if (prop === 'webServer') return webServer;
      if (prop === 'get') {
        return (name, ...rest) => {
          if (name === 'webServer') return webServer;
          try {
            if (typeof target.get === 'function') return target.get(name, ...rest);
          } catch {
            /* fallthrough */
          }
          return undefined;
        };
      }
      let value;
      try {
        value = Reflect.get(target, prop, target);
      } catch {
        return undefined;
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has(target, prop) {
      if (prop === 'webServer') return true;
      try {
        return Reflect.has(target, prop);
      } catch {
        return false;
      }
    },
  });
}

/** Minimal forged owner: register() only ever calls `owner.effect(fn, label)`. */
function forgedOwner(webServer) {
  return {
    webServer,
    effect(fn, label) {
      try {
        const result = fn();
        return typeof result === 'function' ? result : () => {};
      } catch (err) {
        log(`forged effect failed (${label}): ${err?.message}`);
        return () => {};
      }
    },
  };
}

/**
 * Build the per-prototype patch state: queue, webServer resolution, poll, wrapper.
 * @param original - the untouched `register` implementation.
 * @param label    - which installation path created this state (diagnostics).
 */
function createState(original, label) {
  /** @type {any} context that owns the route (inject-captured), when visible */
  let webCtx = null;
  /** @type {any} raw webServer service instance found by reflect/poll */
  let webServerInstance = null;
  /** @type {Array<{thisArg:any, owner:any, channel:string, handler:any}>} */
  const queue = [];
  let pollTimer = null;
  let flushed = 0;

  function resolveWebServer(owner) {
    return (
      reflectGet(owner, 'webServer') ||
      webServerInstance ||
      (webCtx ? reflectGet(webCtx, 'webServer') : undefined) ||
      reflectGet(rootCtx, 'webServer') ||
      null
    );
  }

  /**
   * Attempt one registration once a webServer instance is visible.
   * Always passes `withWebServer(owner, web)` — never `webCtx` itself — so
   * `original` still binds `owner.effect` to the caller's context, and returns
   * the host disposer untouched. Returns `null` when no webServer is visible yet.
   * Synchronous host errors are deliberately NOT swallowed here: once webServer
   * is visible, a throw is a real registration error (bad/reserved channel,
   * duplicate route, inactive fiber) and the caller (dsh-compat) relies on it.
   */
  function doRegister(thisArg, owner, channel, handler) {
    const web = resolveWebServer(owner);
    if (!web) return null;
    const dispose = original.call(thisArg, withWebServer(owner, web), channel, handler);
    webServerInstance = web;
    return { dispose };
  }

  function runItemDispose(item) {
    const d = item.dispose;
    item.dispose = null;
    if (typeof d === 'function') {
      try {
        d();
      } catch (err) {
        log(`dispose failed for ${item.channel}: ${err?.message}`);
      }
    }
  }

  function flushQueue() {
    if (!queue.length) return;
    const pending = queue.splice(0, queue.length);
    const retry = [];
    for (const item of pending) {
      if (item.cancelled) continue;
      try {
        const res = doRegister(item.thisArg, item.owner, item.channel, item.handler);
        if (!res) {
          retry.push(item);
        } else {
          flushed += 1;
          item.dispose = typeof res.dispose === 'function' ? res.dispose : null;
          // A registration can reentrantly trigger its own caller's disposer.
          if (item.cancelled) runItemDispose(item);
        }
      } catch (err) {
        log(`queued register failed for ${item.channel}: ${err?.message}`);
        if (!item.cancelled) retry.push(item);
      }
    }
    queue.push(...retry);
    if (retry.length === 0 && !queue.length) stopPoll();
  }

  function stopPoll() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
    log(`poll done: ${flushed} queued registration(s) flushed`);
  }

  function startPoll() {
    if (pollTimer) return;
    const deadline = Date.now() + POLL_MAX_MS;
    pollTimer = setInterval(() => {
      try {
        if (!webCtx && !webServerInstance) {
          const web = reflectGet(rootCtx, 'webServer');
          if (web) {
            webServerInstance = web;
            log('webServer found via root-context poll');
          }
        }
        flushQueue();
        if (Date.now() > deadline && queue.length) {
          clearInterval(pollTimer);
          pollTimer = null;
          log(`poll gave up with ${queue.length} item(s) still queued`);
        }
      } catch (err) {
        log(`poll error: ${err?.message}`);
      }
    }, POLL_MS);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  const wrapper = function register(owner, channel, handler) {
    const item = { thisArg: this, owner, channel, handler, cancelled: false, dispose: null };
    try {
      const res = doRegister(this, owner, channel, handler);
      // Disposer passthrough: callers own the mounted route's lifetime.
      if (res) return typeof res.dispose === 'function' ? res.dispose : () => {};
    } catch (err) {
      log(`direct register failed for ${channel}: ${err?.message}`);
      throw err;
    }
    // webServer not ready yet — queue and register once it appears.
    queue.push(item);
    log(`queued ${channel} (webServer not ready)`);
    startPoll();
    return () => {
      if (item.cancelled) return;
      item.cancelled = true;
      const i = queue.indexOf(item);
      if (i >= 0) queue.splice(i, 1);
      runItemDispose(item);
      if (!queue.length) stopPoll();
    };
  };
  Object.defineProperty(wrapper, 'name', { value: 'register', configurable: true });

  /**
   * Deliver a context that owns `webServer` (from `ctx.inject(['webServer'])`
   * or the apply-time reflect lookup). The scope is used to resolve the webServer
   * service instance, NOT substituted as effect owner; safe to call repeatedly
   * and before/after any queued registration.
   */
  function setWebCtx(scope) {
    webCtx = scope;
    const web = reflectGet(scope, 'webServer');
    if (web) webServerInstance = web;
    log('webServer context captured');
    flushQueue();
  }

  return {
    label,
    original,
    wrapper,
    setWebCtx,
    flushQueue,
    queue,
    get flushed() {
      return flushed;
    },
    get hasWebServer() {
      return Boolean(webCtx || webServerInstance);
    },
  };
}

/**
 * Patch one Connection prototype exactly once.
 * @param proto - HostConnectionService.prototype (or an instance's prototype).
 * @param label - diagnostic label for the path that installed it.
 * @returns `{ ok, already?, reason?, state? }`
 */
function installPatch(proto, label) {
  if (!proto) return { ok: false, reason: 'no-prototype' };
  if (proto[PATCH_FLAG]) return { ok: true, already: true, state: proto[STATE_FLAG] };
  const original = proto.register;
  if (typeof original !== 'function') return { ok: false, reason: 'no-register' };

  const state = createState(original, label);
  proto.register = state.wrapper;
  proto[PATCH_FLAG] = true;
  proto[STATE_FLAG] = state;

  // 标记「老接口已被补丁保活」，供 dsh-compat 的报告与预检读取（也方便现场排障）。
  try {
    globalThis.__DSH_RPC_FIX__ = {
      version: PLUGIN_VERSION,
      flag: String(PATCH_FLAG),
      installedBy: label,
      installedAt: new Date().toISOString(),
    };
  } catch {
    /* 只读全局环境时忽略 */
  }
  try {
    localCompat.note(
      'dsh-rpc-fix',
      'host.rpc-channel',
      'connection.rpc.handle + 本补丁（老接口保活）',
      `HostConnectionService#register 已包一层 (${label})`,
    );
    localCompat.writeReport({ plugin: 'dsh-rpc-fix', pluginVersion: PLUGIN_VERSION, records: localCompat.records() });
  } catch {
    /* 报告失败不影响补丁 */
  }
  return { ok: true, already: false, state };
}

/** Install on the class exported by the kernel package, before any plugin runs. */
async function installAtModuleScope() {
  try {
    const mod = await import(CONNECTION_SPECIFIER);
    const ctor = mod?.HostConnectionService;
    if (typeof ctor !== 'function') return { ok: false, reason: 'no HostConnectionService export' };
    const result = installPatch(ctor.prototype, 'module-eval');
    return result;
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) };
  }
}

// ── 无竞态路径 1/2：模块求值期安装 ───────────────────────────────────────────
// 排在本 bundle 之后的插件此刻连模块都没加载，因此不可能有调用落在窗口里。
const EARLY = { attempted: true, ok: false, already: false, reason: '' };
try {
  const result = await installAtModuleScope();
  EARLY.ok = result.ok;
  EARLY.already = Boolean(result.already);
  EARLY.reason = result.ok ? '' : (result.reason ?? 'unknown');
  log(
    result.ok
      ? `early patch ${result.already ? 'already installed' : 'installed on HostConnectionService.prototype'}`
      : `early patch skipped: ${EARLY.reason}`,
  );
} catch (err) {
  EARLY.reason = err?.message ?? String(err);
  log(`early patch threw: ${EARLY.reason}`);
}

function apply(ctx) {
  rootCtx = ctx;
  /** Buffered webServer-bearing scope: it often arrives before the patch state exists. */
  const pending = { scope: null };
  const deliver = (scope) => {
    pending.scope = scope;
    const proto = pending.proto ?? null;
    const state = proto?.[STATE_FLAG];
    if (state) state.setWebCtx(scope);
  };

  // ── 无竞态路径 2/2：apply 同步期安装 ────────────────────────────────────────
  try {
    const direct = reflectGet(ctx, 'connection');
    if (direct) {
      const result = installPatch(Object.getPrototypeOf(direct), 'apply-sync');
      log(`apply sync patch: ${result.ok ? (result.already ? 'already installed' : 'installed') : result.reason}`);
      if (result.state) {
        pending.proto = Object.getPrototypeOf(direct);
        if (pending.scope) result.state.setWebCtx(pending.scope);
      }
    } else {
      log('apply sync patch: connection service not ready yet');
    }
  } catch (err) {
    log(`apply sync patch failed: ${err?.message}`);
  }

  // webServer scope：先到的那个版本被缓冲，补丁状态一出现就补投（修 v2 丢作用域）。
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        deliver(scope);
      } catch (err) {
        log(`webServer scope delivery failed: ${err?.message}`);
      }
    });
  } catch (err) {
    log(`inject(webServer) failed: ${err?.message}`);
  }

  try {
    ctx.inject(['connection'], (scope) => {
      const connection = scope?.connection;
      if (!connection) {
        log('connection service missing in inject callback');
        return;
      }
      const proto = Object.getPrototypeOf(connection);
      const result = installPatch(proto, 'inject-callback');
      if (!result.ok) {
        log(`inject-callback patch failed: ${result.reason}`);
        return;
      }
      pending.proto = proto;
      if (pending.scope) result.state.setWebCtx(pending.scope);
      log(result.already ? 'patch already installed; webServer setter rewired' : 'patch ready; webServer setter wired');
    });
  } catch (err) {
    log(`inject(connection) failed: ${err?.message}`);
  }

  log(`apply complete (early=${EARLY.ok ? 'ok' : 'skipped'}${EARLY.already ? '/already' : ''})`);
}

const inject = [];
apply.inject = inject;

/** Test/diagnostic surface — the loader only reads `name`/`inject`/`apply`. */
const __internals = { installPatch, installAtModuleScope, stateOf: (proto) => proto?.[STATE_FLAG], EARLY, PATCH_FLAG, STATE_FLAG, forgedOwner };

export { name, inject, apply, __internals };
export default apply;
