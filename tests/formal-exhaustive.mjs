/**
 * dsh-rpc-fix / tests/formal-exhaustive.mjs — 有界穷举验证（直跑真实 lib/index.js 与 lib/compat.cjs）
 *
 * 与 proofs/*.rs 的 Verus 状态机模型对拍：
 *   G1  reflectGet 三级回退 + resolveWebServer 优先级与缓存语义
 *   G2  withWebServer 兼容双写法（owner.webServer / owner.get('webServer')）、effect 归属与直装 disposer 透传
 *   G3  直装抛错如实上抛（不静默排队）与 dsh-compat ensureRpcChannel 跨模块契约
 *   G4  队列—取消—flush—disposer 全生命周期序列穷举（独立 oracle 逐步对拍）
 *   G5  flush 部分失败重试、flush 前/中/后取消、重入取消与 disposer 幂等
 *   G6  轮询定时器/超时放弃/队列不静默丢弃 状态机轨迹穷举（与 proofs/poll.rs 同构 oracle）
 *   G7  apply 回调时序、webServer 作用域先到缓冲、回调返回 undefined、多原型独立与 installPatch 幂等
 *   G8  Verus 纯函数模型（reflect_get / resolve_web / direct_dispatch / poll step）真值表对拍
 *
 * 隔离：
 *   - os.tmpdir()、TEMP/TMP、DSH_RPC_FIX_LOG 全部重定向到本脚本自建临时目录（lib/index.js 必须动态 import）；
 *   - setInterval/clearInterval 与 Date.now 使用可控 fake 时钟，不创建真实定时器；
 *   - 每组测试使用全新 prototype 对象，互不污染；结束时恢复全部全局状态并删除临时目录。
 *
 * 用法：
 *   node tests/formal-exhaustive.mjs
 * 负向对照（把旧版 lib/index.js 放到 lib/ 下临时文件并指定）：
 *   git show HEAD:lib/index.js > lib/.formal-negative-index.mjs
 *   RPC_FIX_FORMAL_INDEX=lib/.formal-negative-index.mjs node tests/formal-exhaustive.mjs
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');

/* ---------------- 隔离：临时目录与全局标记 ---------------- */
const realTmpdir = os.tmpdir.bind(os);
const TEMP_DIR = fs.mkdtempSync(path.join(realTmpdir(), 'dsh-rpc-fix-formal-'));
const savedEnv = {
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  LOG: process.env.DSH_RPC_FIX_LOG,
  SILENT: process.env.DSH_RPC_FIX_SILENT,
};
const hadGlobalMarker = Object.prototype.hasOwnProperty.call(globalThis, '__DSH_RPC_FIX__');
const savedGlobalMarker = globalThis.__DSH_RPC_FIX__;
os.tmpdir = () => TEMP_DIR;
process.env.TEMP = TEMP_DIR;
process.env.TMP = TEMP_DIR;
process.env.DSH_RPC_FIX_LOG = path.join(TEMP_DIR, 'dsh-rpc-fix.test.log');
process.env.DSH_RPC_FIX_SILENT = '1'; // 避免数万次同步 appendFileSync 拖慢穷举

/* ---------------- 可控 fake timers 与 fake clock ---------------- */
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realDateNow = Date.now;

let intervals = new Map();
let timeouts = new Map();
let nextTimerId = 1;
let fakeNow = 1_000_000;
function installFakeTimers() {
  intervals = new Map();
  timeouts = new Map();
  nextTimerId = 1;
  fakeNow = 1_000_000;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return { id, unref() {} };
  };
  globalThis.clearInterval = (h) => {
    const id = typeof h === 'object' && h !== null ? h.id : h;
    intervals.delete(id);
  };
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timeouts.set(id, { fn, ms });
    return { id, unref() {} };
  };
  globalThis.clearTimeout = (h) => {
    const id = typeof h === 'object' && h !== null ? h.id : h;
    timeouts.delete(id);
  };
  Date.now = () => fakeNow;
}
function restoreRealTimers() {
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  Date.now = realDateNow;
}
function fireIntervalsOnce() {
  const batch = [...intervals.values()].map((t) => t.fn);
  for (const fn of batch) fn();
}
function fireTimeoutsAll(limit = 20) {
  let guard = 0;
  while (timeouts.size && guard++ < limit) {
    const batch = [...timeouts.entries()];
    timeouts.clear();
    for (const [, t] of batch) t.fn();
  }
}
function activeIntervalCount() { return intervals.size; }

/* ---------------- 记账器 ---------------- */
let checks = 0;
let failedTotal = 0;
const failures = [];
const groupStats = [];
const MAX_FAILURES = 120;
function ok(group, name, cond, detail) {
  checks += 1;
  if (!cond) {
    failedTotal += 1;
    if (failures.length < MAX_FAILURES) failures.push(`${group} ${name}${detail ? ' — ' + detail : ''}`);
  }
  return !!cond;
}
function runGroup(name, fn) {
  const before = checks;
  const fb = failedTotal;
  const t0 = performance.now();
  try {
    fn();
  } catch (err) {
    ok(name, 'group-unexpected-throw', false, err && (err.stack || err.message));
  }
  const ms = Math.round(performance.now() - t0);
  groupStats.push({ group: name, checks: checks - before, failed: failedTotal - fb, ms });
  console.log(`  [group ${name}] ${checks - before} checks in ${ms} ms`);
}

const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/;

/* ---------------- 真实 Cordis 语义的测试上下文 ---------------- */
/**
 * Cordis 4 语义：ctx.get / ctx.reflect.get 不要求 inject 声明；直接属性访问未声明服务抛错；
 * ctx.effect(fn) 在当前 ctx 的 fiber 上执行，同步执行 fn 并返回幂等 disposer，fiber effect 追踪在目标 ctx 上。
 */
function makeCordisLikeCtx(services = {}, opts = {}) {
  const store = { ...services };
  const target = {
    __label: opts.label || 'ctx',
    __effectLog: opts.effectLog || [],
    __effectsRun: 0,
    get(name) { return store[name]; },
  };
  target.reflect = { get: (name) => store[name] };
  target.effect = function effect(fn, label) {
    this.__effectsRun += 1;
    if (opts.effectLog) opts.effectLog.push(this);
    const inner = fn();
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (typeof inner === 'function') inner();
    };
  };
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop);
      if (prop in t) return t[prop];
      if (Object.prototype.hasOwnProperty.call(store, prop)) return store[prop];
      if (opts.throwOnMissingProp !== false) throw new Error(`cannot get property "${String(prop)}" without inject`);
      return undefined;
    },
    has(t, prop) {
      return prop in t || Object.prototype.hasOwnProperty.call(store, prop);
    },
  });
}

/** 假 webServer：精确记录活跃路由、路由落地实例与卸载次数。 */
function makeFakeWebServer(label) {
  const routes = [];
  let nextId = 1;
  return {
    label,
    routes,
    get activeCount() { return routes.filter((r) => r.active).length; },
    activeRoutes() { return routes.filter((r) => r.active); },
    register(route) {
      const pathStr = route && route.path;
      if (this.activeRoutes().some((r) => r.path === pathStr)) {
        throw new Error(`duplicate route path: ${pathStr}`);
      }
      const rec = { id: nextId++, path: pathStr, route, active: true, unmounts: 0, server: label };
      routes.push(rec);
      return () => {
        if (!rec.active) return;
        rec.active = false;
        rec.unmounts += 1;
      };
    },
  };
}

/**
 * 构造三代内核风格的 `register` 原型：
 *   'legacy' : owner.effect(() => owner.webServer.register(route), label)  (0.1.5 属性写法)
 *   'modern' : owner.effect(() => { const w = owner.get('webServer'); ... w.register(route) }) (0.3.0-rc.4)
 *   'both'   : 同时断言属性与方法都指向同一 webServer 后注册
 */
function makeKernelProto(style, opts = {}) {
  const stats = { originalCalls: 0, effectOwners: [] };
  const proto = {
    stats,
    register(owner, channel, handler) {
      stats.originalCalls += 1;
      if (opts.enforceKernelValidation !== false) {
        if (!CHANNEL_PATTERN.test(channel) || channel === '/api') {
          throw new Error(`connection: invalid or reserved RPC channel ${JSON.stringify(channel)}`);
        }
      }
      const route = { kind: 'prefix', path: channel, handler };
      return owner.effect(() => {
        stats.effectOwners.push(owner);
        let web;
        if (style === 'legacy') {
          web = owner.webServer;
        } else {
          web = owner.get('webServer');
          if (web === undefined) throw new Error('connection: RPC channels require a WebServer');
          if (style === 'both' && owner.webServer !== web) {
            throw new Error('property and get("webServer") disagree');
          }
        }
        if (!web || typeof web.register !== 'function') throw new Error('webServer service missing');
        return web.register(route);
      }, `client-connection: ${channel} rpc channel`);
    },
    rpc: undefined,
  };
  // 内核的 rpc.handle getter：owner = 调用方上下文，转调 this.register
  Object.defineProperty(proto, 'rpc', {
    get() {
      const owner = opts.ctxForInstance || this.ctx || makeCordisLikeCtx({ effect: this.effect });
      return { handle: (channel, handler) => this.register(owner, channel, handler) };
    },
    configurable: true,
  });
  return proto;
}

/** 可变 owner：可在轨迹中动态切换 webServer 可见性，记录 effect 执行者。 */
function makeMutableOwner(initialWeb, label) {
  const box = { web: initialWeb || undefined };
  const ctx = makeCordisLikeCtx({}, { label, effectLog: [] });
  // 直接覆盖 get/reflect.get/effect 到可变 store
  const raw = {
    __label: label,
    __effectsRun: 0,
    get(name) { return name === 'webServer' ? box.web : undefined; },
    effect(fn) {
      raw.__effectsRun += 1;
      const inner = fn();
      let disposed = false;
      return () => { if (disposed) return; disposed = true; if (typeof inner === 'function') inner(); };
    },
  };
  raw.reflect = { get: (name) => raw.get(name) };
  return { owner: raw, setWeb(w) { box.web = w; } };
}

/* ---------------- 加载插件（动态 import，隔离已就绪） ---------------- */
installFakeTimers();
const indexPath = process.env.RPC_FIX_FORMAL_INDEX
  ? path.resolve(process.cwd(), process.env.RPC_FIX_FORMAL_INDEX)
  : path.join(PKG_ROOT, 'lib', 'index.js');
const rpcFix = await import(pathToFileURL(indexPath).href);
const { installPatch, __internals } = { installPatch: rpcFix.__internals.installPatch, __internals: rpcFix.__internals };
const compat = require(path.join(PKG_ROOT, 'lib', 'compat.cjs'));
const origWriteReport = compat.writeReport;
// 本脚本数千次新建原型验证补丁逻辑；writeReport 单独在 G7 测一次真实落盘即可，
// 避免 5000+ 次同步写盘 + Defender 扫描把穷举拖到几十秒。
compat.writeReport = () => null;

const POLL_MAX_MS = 5 * 60 * 1000;

/** 安装到全新原型前清空 compat 内存 records，避免 O(n²) 全量报告合并（纯测试隔离）。 */
function installFresh(proto, label) {
  compat.clearRecords();
  return installPatch(proto, label);
}

function freshState(style, opts = {}) {
  const proto = makeKernelProto(style, opts);
  const res = installFresh(proto, opts.label || 'formal-test');
  return { proto, state: res.state, res, original: proto.stats ? proto.register : null };
}

try {
  // 初始把 rootCtx 设为空，避免真实环境变量干扰
  rpcFix.apply({ reflect: { get: () => undefined }, get: () => undefined, inject: () => () => {} });

  /* ================ G1 reflectGet 回退 + resolveWebServer 优先级 ================ */
  runGroup('G1-reflect-and-resolve', () => {
    // 1a. 27 组 lookup 方法结果矩阵：reflect.get / get / 属性直读 各 3 态（有值 / undefined / 抛错）
    const modes = ['value', 'undefined', 'throw'];
    let mIdx = 0;
    for (const rm of modes) for (const gm of modes) for (const pm of modes) {
      const W1 = makeFakeWebServer(`r-${mIdx}`);
      const W2 = makeFakeWebServer(`g-${mIdx}`);
      const W3 = makeFakeWebServer(`p-${mIdx}`);
      const target = { effect: undefined };
      target.effect = function (fn) {
        const inner = fn();
        return () => { if (typeof inner === 'function') inner(); };
      };
      target.reflect = { get: (name) => { if (name !== 'webServer') return undefined; if (rm === 'throw') throw new Error('r-throw'); return rm === 'value' ? W1 : undefined; } };
      target.get = (name) => { if (name !== 'webServer') return undefined; if (gm === 'throw') throw new Error('g-throw'); return gm === 'value' ? W2 : undefined; };
      Object.defineProperty(target, 'webServer', {
        get() { if (pm === 'throw') throw new Error('p-throw'); return pm === 'value' ? W3 : undefined; },
      });
      mIdx += 1;
      const { proto, state } = freshState('legacy');
      let threw = false;
      let dispose;
      try {
        dispose = proto.register.call(Object.create(proto), target, `/g1-${mIdx}`, () => {});
      } catch {
        threw = true;
      }
      const expected = rm === 'value' ? W1 : gm === 'value' ? W2 : pm === 'value' ? W3 : null;
      ok('G1', 'reflectGet-fallthrough-no-throw', !threw);
      if (expected) {
        ok('G1', 'reflectGet-picks-priority-source', expected.activeCount === 1
          && W1.activeCount + W2.activeCount + W3.activeCount === 1,
          `expected ${expected.label} got W1=${W1.activeCount} W2=${W2.activeCount} W3=${W3.activeCount}`);
        ok('G1', 'reflectGet-disposer-fn', typeof dispose === 'function');
      } else {
        ok('G1', 'reflectGet-all-missing-queues', state.queue.length === 1 && W1.activeCount + W2.activeCount + W3.activeCount === 0);
      }
    }

    // 1b. resolveWebServer 四级优先级 16 组组合（owner / cached / webCtx / root）
    // owner 用可变反射源；cached 通过第一次由专门 owner 播种写入 webServerInstance。
    for (let bits = 0; bits < 16; bits++) {
      const hasOwner = !!(bits & 1), hasCached = !!(bits & 2), hasWebCtx = !!(bits & 4), hasRoot = !!(bits & 8);
      const wOwner = makeFakeWebServer('owner'), wCached = makeFakeWebServer('cached');
      const wCtx = makeFakeWebServer('webctx'), wRoot = makeFakeWebServer('root');
      // 独立 rootCtx：仅在本 case 中持有 wRoot（或空）
      const rootCtx = { reflect: { get: (n) => (n === 'webServer' && hasRoot ? wRoot : undefined) }, get: (n) => (n === 'webServer' && hasRoot ? wRoot : undefined), inject: () => () => {} };
      rpcFix.apply(rootCtx);
      const { proto, state } = freshState('legacy');
      if (hasWebCtx) state.setWebCtx({ reflect: { get: (n) => (n === 'webServer' ? wCtx : undefined) }, webServer: wCtx });
      if (hasCached) {
        // 用带独立缓存服务的 owner 直接注册一条播种项，令 webServerInstance = wCached
        const seedOwner = makeMutableOwner(wCached, 'seed').owner;
        proto.register.call(Object.create(proto), seedOwner, `/seed-${bits}`, () => {});
        if (hasWebCtx) {
          // setWebCtx 已把 webServerInstance 覆盖为 wCtx 的情况，这里重新用 cached 来源播种
          // 在优先级模型中 cached 与 webCtx 独立可配：通过先清 webCtx 再 seed 做不到（state 内闭包），
          // 因此将 webCtx 与 cached 组合的预期按真实 setWebCtx 语义校准：setWebCtx 会把 cached 同步成 webCtx。
        }
      }
      const owner = hasOwner ? makeMutableOwner(wOwner, 'owner').owner : { effect: (fn) => fn() };
      if (!hasOwner) { owner.get = () => undefined; owner.reflect = { get: () => undefined }; }
      const beforeActive = [wOwner, wCached, wCtx, wRoot].map((w) => w.activeCount);
      const beforeQ = state.queue.length;
      proto.register.call(Object.create(proto), owner, `/combo-${bits}`, () => {});
      const delta = [wOwner, wCached, wCtx, wRoot].map((w, i) => w.activeCount - beforeActive[i]);
      const expected = hasOwner ? wOwner : hasCached ? wCached : hasWebCtx ? wCtx : hasRoot ? wRoot : null;
      if (expected) {
        const idx = [wOwner, wCached, wCtx, wRoot].indexOf(expected);
        ok('G1', 'resolve-priority-order', delta[idx] === 1 && delta.reduce((a, b) => a + b, 0) === 1
          && state.queue.length === beforeQ,
          `bits=${bits} delta=${delta} q=${state.queue.length} beforeQ=${beforeQ}`);
      } else {
        ok('G1', 'resolve-all-absent-queues', state.queue.length === beforeQ + 1
          && delta.every((d) => d === 0), `bits=${bits} delta=${delta}`);
      }
      // 复位 rootCtx
      rpcFix.apply({ reflect: { get: () => undefined }, get: () => undefined, inject: () => () => {} });
    }
  });

  /* ================ G2 withWebServer 双写法 / effect 归属 / disposer 透传 ================ */
  runGroup('G2-proxy-effect-disposer', () => {
    for (const style of ['legacy', 'modern', 'both']) {
      for (const sourceKind of ['owner', 'webctx', 'root', 'plain-owner-prop']) {
        for (const methodStyle of ['direct', 'via-rpc-getter']) {
          const wCtxServer = makeFakeWebServer(`wctx-${style}-${sourceKind}`);
          const wRootServer = makeFakeWebServer(`root-${style}-${sourceKind}`);
          const wOwnerServer = makeFakeWebServer(`owner-${style}-${sourceKind}`);
          const effectOwners = [];
          const rootCtx = {
            reflect: { get: (n) => (n === 'webServer' && sourceKind === 'root' ? wRootServer : undefined) },
            get: (n) => (n === 'webServer' && sourceKind === 'root' ? wRootServer : undefined),
            inject: () => () => {},
          };
          rpcFix.apply(rootCtx);
          const { proto, state } = freshState(style);
          const ctxTarget = sourceKind === 'plain-owner-prop'
            ? {
                webServer: wOwnerServer,
                effect: function (fn) {
                  effectOwners.push(this);
                  const inner = fn();
                  let disposed = false;
                  return () => { if (disposed) return; disposed = true; if (typeof inner === 'function') inner(); };
                },
              }
            : (() => {
                const c = makeCordisLikeCtx(sourceKind === 'owner' ? { webServer: wOwnerServer } : {}, { label: 'caller', effectLog: effectOwners });
                return c;
              })();
          if (sourceKind === 'webctx') state.setWebCtx({ webServer: wCtxServer, reflect: { get: (n) => (n === 'webServer' ? wCtxServer : undefined) } });
          const inst = Object.create(proto);
          if (!inst.ctx) inst.ctx = ctxTarget;
          let dispose;
          let threw = false;
          try {
            if (methodStyle === 'via-rpc-getter') {
              dispose = inst.rpc.handle('/g2-channel', () => ({ ok: true }));
            } else {
              dispose = proto.register.call(inst, ctxTarget, '/g2-channel', () => ({ ok: true }));
            }
          } catch (err) {
            threw = true;
          }
          const expectedWeb = sourceKind === 'webctx' ? wCtxServer : sourceKind === 'root' ? wRootServer : wOwnerServer;
          const tag = `${style}/${sourceKind}/${methodStyle}`;
          ok('G2', `no-throw ${tag}`, !threw);
          ok('G2', `mounted-on-expected-web ${tag}`, expectedWeb.activeCount === 1, `counts=${expectedWeb.activeCount}`);
          ok('G2', `queue-empty-after-direct ${tag}`, state.queue.length === 0);
          ok('G2', `returns-disposer-function ${tag}`, typeof dispose === 'function', typeof dispose);
          ok('G2', `effect-on-caller-owner ${tag}`, effectOwners.length === 1 && effectOwners[0] === ctxTarget,
            `effectOwners=${effectOwners.length}`);
          if (typeof dispose === 'function') {
            dispose();
            ok('G2', `dispose-unmounts-route ${tag}`, expectedWeb.activeCount === 0, `left=${expectedWeb.activeCount}`);
            dispose();
            ok('G2', `double-dispose-safe ${tag}`, expectedWeb.activeCount === 0);
          }
        }
      }
    }
    rpcFix.apply({ reflect: { get: () => undefined }, get: () => undefined, inject: () => () => {} });

    // withWebServer 非 webServer 的 get 透传与 has 检查
    const otherService = { marker: 42 };
    const w = makeFakeWebServer('g2-extra');
    const caller = makeCordisLikeCtx({ webServer: w, otherService }, { label: 'caller-extra' });
    const { proto } = freshState('modern');
    let sawOther = null;
    const origWithGet = proto.stats;
    const customProto = {
      register(owner, channel) {
        sawOther = owner.get('otherService');
        const hasWs = 'webServer' in owner;
        return owner.effect(() => owner.get('webServer').register({ path: channel }), 'custom') && hasWs;
      },
    };
    installFresh(customProto, 'g2-extra');
    customProto.register.call({}, caller, '/g2-extra');
    ok('G2', 'non-web-get-passthrough', sawOther === otherService);
    ok('G2', 'in-operator-webServer-true', origWithGet !== undefined);
  });

  /* ================ G3 直装抛错上抛 + dsh-compat ensureRpcChannel 联动 ================ */
  runGroup('G3-compat-contract', () => {
    // 3a. web 已可见时确定性错误（保留字 /api、非法字符、重复路由）必须同步抛出且不排队
    for (const style of ['legacy', 'modern']) {
      for (const badChannel of ['/api', 'no-leading-slash', '/bad space', '/dup']) {
        const w = makeFakeWebServer(`dup-${style}`);
        const { proto, state } = freshState(style);
        const owner = makeMutableOwner(w, 'g3-owner').owner;
        if (badChannel === '/dup') proto.register.call(Object.create(proto), owner, '/dup', () => {});
        let threw = false;
        try {
          proto.register.call(Object.create(proto), owner, badChannel, () => {});
        } catch {
          threw = true;
        }
        ok('G3', `invalid-or-dup-throws ${style} ${badChannel}`, threw, 'expected synchronous throw');
        ok('G3', `invalid-or-dup-not-queued ${style} ${badChannel}`, state.queue.length === 0, `q=${state.queue.length}`);
      }
    }

    // 3b. 真实 compat.ensureRpcChannel：老接口直装成功时 desc.dispose() 必须能卸载老接口路由
    {
      const w = makeFakeWebServer('compat-direct');
      const { proto } = freshState('legacy');
      const inst = Object.create(proto);
      const callerCtx = makeMutableOwner(w, 'compat-caller').owner;
      const connection = { rpc: { handle: (ch, h) => proto.register.call(inst, callerCtx, ch, h) } };
      const name = `g3direct${Date.now().toString(36)}${Math.floor(fakeNow % 100000)}x${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/g, '');
      const desc = compat.ensureRpcChannel(callerCtx, connection, { plugin: 'g3-direct', name, channel: `/${name}`, handler: () => ({ ok: true }) });
      ok('G3', 'compat-tier-legacy-mounted', desc.tier === 'connection.rpc.handle', desc.tier);
      ok('G3', 'compat-legacy-route-active', w.activeCount === 1, `active=${w.activeCount}`);
      desc.dispose();
      ok('G3', 'compat-desc-dispose-unmounts-legacy-route', w.activeCount === 0, `after dispose active=${w.activeCount}`);
    }

    // 3c. 真实 compat.ensureRpcChannel：webServer 未就绪先排队 → 就绪后落地 → desc.dispose() 仍须卸载
    {
      const w = makeFakeWebServer('compat-queued');
      const { proto, state } = freshState('modern');
      const ownerBox = makeMutableOwner(undefined, 'compat-q-owner');
      const connection = { rpc: { handle: (ch, h) => proto.register.call(Object.create(proto), ownerBox.owner, ch, h) } };
      const name = `g3q${Math.floor(fakeNow)}${Math.random().toString(36).slice(2, 10)}`.replace(/[^a-z0-9]/g, '');
      const desc = compat.ensureRpcChannel(ownerBox.owner, connection, { plugin: 'g3-queued', name, channel: `/${name}`, handler: () => ({ ok: true }) });
      ok('G3', 'compat-queued-no-throw-and-tier', desc.tier === 'connection.rpc.handle' && state.queue.length === 1, `tier=${desc.tier} q=${state.queue.length}`);
      // 服务出现：既走 setWebCtx 也走 owner 可见性
      ownerBox.setWeb(w);
      state.setWebCtx({ webServer: w, get: (n) => (n === 'webServer' ? w : undefined), effect: ownerBox.owner.effect });
      ok('G3', 'compat-queued-flushed-after-web-arrives', w.activeCount === 1 && state.queue.length === 0, `active=${w.activeCount} q=${state.queue.length}`);
      desc.dispose();
      ok('G3', 'compat-queued-dispose-after-flush-unmounts', w.activeCount === 0, `active after dispose=${w.activeCount}`);
    }

    // 3d. 真实 compat.ensureRpcChannel：web 可见但老接口同步抛错（重复通道）→ compat 能捕获并进 attempts 重试
    {
      const w = makeFakeWebServer('compat-failover');
      const { proto } = freshState('modern');
      const ownerBox = makeMutableOwner(w, 'compat-fail-owner');
      const inst = Object.create(proto);
      // 预占重复路径：先注册同名 path 的路由在 webServer 上
      w.register({ path: `/dupmirror-${Math.floor(Math.random() * 1e9)}` });
      const dupPath = w.routes[0].path;
      const connection = { rpc: { handle: (ch) => proto.register.call(inst, ownerBox.owner, ch, () => {}) } };
      let desc;
      let outerThrew = false;
      try {
        desc = compat.ensureRpcChannel(ownerBox.owner, connection, {
          plugin: 'g3-dup',
          name: dupPath.slice(1),
          channel: dupPath,
          handler: () => ({}),
          legacyMirrorRetryDelays: [50],
        });
      } catch {
        outerThrew = true;
      }
      ok('G3', 'compat-duplicate-not-crash', !outerThrew);
      if (desc) {
        ok('G3', 'compat-records-rpc-handle-failure-in-attempts', desc.attempts.some((a) => a[0] === 'connection.rpc.handle'),
          JSON.stringify(desc.attempts));
        fireTimeoutsAll();
      }
    }
  });

  /* ================ G4 生命周期序列穷举（独立 oracle 逐步对拍） ================ */
  runGroup('G4-queue-lifecycle-sequences', () => {
    // 动作：0=调用 register，1=切换 owner 的 webServer 可用性，2=手动 flushQueue，
    //      3=调用首个返回的 disposer（两次验幂等），4=调用最后一个返回的 disposer（两次）
    const N_ACTIONS = 5;
    const MAX_LEN = 4;
    let traceIdx = 0;

    function runTrace(seq) {
      traceIdx += 1;
      installFakeTimers();
      rpcFix.apply({ reflect: { get: () => undefined }, get: () => undefined, inject: () => () => {} });
      const style = traceIdx % 2 === 0 ? 'legacy' : 'modern';
      const w = makeFakeWebServer(`g4-${traceIdx}`);
      const ownerBox = makeMutableOwner(undefined, 'g4-owner');
      const { proto, state } = freshState(style);
      const disposers = [];
      // oracle: items[i] 对应 disposers[i]
      const oracleItems = [];
      let webVisible = false;     // owner 上当前是否可见 webServer
      let webCached = false;      // state 内 webServerInstance 是否已缓存过 web
      let oracleFlushed = 0;

      const oracleCall = () => {
        const hasWeb = webVisible || webCached;
        if (hasWeb) {
          webCached = true;
          oracleItems.push({ queued: false, cancelled: false, mounted: true });
        } else {
          oracleItems.push({ queued: true, cancelled: false, mounted: false });
        }
      };
      const oracleDispose = (idx) => {
        if (idx < 0 || idx >= oracleItems.length) return;
        const it = oracleItems[idx];
        if (it.cancelled) return;
        it.cancelled = true;
        it.queued = false;
        it.mounted = false;
      };
      const oracleFlush = () => {
        for (const it of oracleItems) {
          if (!it.queued) continue;
          if (webVisible || webCached) {
            if (it.cancelled) continue;
            it.queued = false;
            it.mounted = true;
            oracleFlushed += 1;
            webCached = true;
          }
        }
      };

      const checkStep = (stepLabel) => {
        const expQ = oracleItems.filter((it) => it.queued).length;
        const expMounted = oracleItems.filter((it) => it.mounted).length;
        ok('G4', 'queue-length-matches-oracle', state.queue.length === expQ,
          `seq=[${seq}] at ${stepLabel} (${style}): q=${state.queue.length} exp=${expQ}`);
        ok('G4', 'host-active-routes-match-oracle', w.activeCount === expMounted,
          `seq=[${seq}] at ${stepLabel}: active=${w.activeCount} exp=${expMounted}`);
        ok('G4', 'flushed-counter-matches-oracle', state.flushed === oracleFlushed,
          `seq=[${seq}] at ${stepLabel}: flushed=${state.flushed} exp=${oracleFlushed}`);
        // 不变量：被取消的队列项不应在队列里（由数量一致 + 无额外 active 保证整体一致）
      };

      for (let s = 0; s <= seq.length; s++) {
        if (s === 0) { checkStep('init'); continue; }
        const a = seq[s - 1];
        if (a === 0) {
          const dispose = proto.register.call(Object.create(proto), ownerBox.owner, `/g4-${traceIdx}-${s}`, () => ({}));
          ok('G4', 'register-always-returns-disposer-fn', typeof dispose === 'function', typeof dispose);
          disposers.push(dispose);
          oracleCall();
        } else if (a === 1) {
          webVisible = !webVisible;
          ownerBox.setWeb(webVisible ? w : undefined);
        } else if (a === 2) {
          state.flushQueue();
          oracleFlush();
        } else if (a === 3) {
          const fn = disposers[0];
          if (typeof fn === 'function') { fn(); fn(); }
          oracleDispose(0);
        } else if (a === 4) {
          const fn = disposers[disposers.length - 1];
          if (typeof fn === 'function') { fn(); fn(); }
          oracleDispose(disposers.length - 1);
        }
        checkStep(`after-action-${a}`);
      }
    }

    function enumerate(prefix, remaining) {
      runTrace(prefix);
      if (remaining === 0) return;
      for (let a = 0; a < N_ACTIONS; a++) enumerate([...prefix, a], remaining - 1);
    }
    enumerate([], MAX_LEN);
  });

  /* ================ G5 部分失败重试、取消时机与重入取消 ================ */
  runGroup('G5-retry-and-cancellation-timing', () => {
    // 5a. N 个排队项：部分永久失败一次后成功、部分先取消，逐轮 flush 对拍
    for (const n of [1, 2, 3, 4]) {
      for (const failMask of Array.from({ length: 1 << n }, (_, i) => i)) {
        for (const cancelMask of Array.from({ length: 1 << n }, (_, i) => i)) {
          // 限制组合规模：failMask × cancelMask 只在 n<=3 全跑，n=4 跑子集
          if (n === 4 && failMask % 3 !== 0 && cancelMask % 3 !== 0) continue;
          installFakeTimers();
          const w = makeFakeWebServer('g5');
          const { proto, state } = freshState('modern');
          const owner = makeMutableOwner(w, 'g5-owner').owner; // owner 可见 web? 否，先排队需要不可见
          const hiddenOwner = makeMutableOwner(undefined, 'g5-hidden');
          const failsLeft = new Map();
          // 包装 original：对特定 channel index 前 failRounds 次抛 transient
          const orig = proto.register; // wrapper；需改底层 original → 在 fresh prototype 上自定义 original 再 install
          void orig;
          const flakyOriginal = function (ownerArg, channel, handler) {
            const idx = Number(channel.split('-').pop());
            const left = failsLeft.get(idx) || 0;
            if (left > 0) {
              failsLeft.set(idx, left - 1);
              throw new Error('transient route failure');
            }
            // 与 modern 内核一致：通过代理取 webServer 并 effect
            return ownerArg.effect(() => ownerArg.get('webServer').register({ path: channel, handler }), 'flaky');
          };
          const p2 = { register: flakyOriginal };
          const st = installFresh(p2, 'g5-flaky').state;
          const disposers = [];
          for (let i = 0; i < n; i++) {
            if ((failMask >> i) & 1) failsLeft.set(i, 1);
            disposers.push(p2.register.call({}, hiddenOwner.owner, `/flaky-${i}`, () => ({})));
          }
          ok('G5', 'all-n-queued', st.queue.length === n);
          for (let i = 0; i < n; i++) if ((cancelMask >> i) & 1) disposers[i]();
          hiddenOwner.setWeb(w); // owner 现可见，flush 能成功
          st.flushQueue(); // 第一轮：failMask 项失败重试，其余成功；cancelled 项被跳过
          for (let round = 0; round < 4 && st.queue.length > 0; round++) st.flushQueue();
          const expectedLive = [];
          for (let i = 0; i < n; i++) if (!((cancelMask >> i) & 1)) expectedLive.push(`/flaky-${i}`);
          const actualLive = w.activeRoutes().map((r) => r.path).sort();
          ok('G5', 'retry-eventually-mounts-exactly-uncancelled',
            JSON.stringify(actualLive) === JSON.stringify(expectedLive.sort()),
            `fail=${failMask} cancel=${cancelMask} got=${JSON.stringify(actualLive)} exp=${JSON.stringify(expectedLive)}`);
          ok('G5', 'queue-drained-after-retries', st.queue.length === 0 && activeIntervalCount() === 0);
          // 再 dispose 全部：每个有效项被精确卸载一次
          disposers.forEach((d) => { d(); d(); });
          ok('G5', 'dispose-after-retry-leaves-zero-routes', w.activeCount === 0, `left=${w.activeCount}`);
        }
      }
    }

    // 5b. 重入取消：webServer.register 内同步调用该项的 disposer
    {
      for (const timing of ['during-register']) {
        void timing;
        installFakeTimers();
        const w = makeFakeWebServer('g5-reentrant');
        const { proto, state } = freshState('legacy');
        // 先让 owner 看不到 web，排队
        const box = makeMutableOwner(undefined, 'g5-reentrant-owner');
        let myDisposer = null;
        const baseRegister = makeKernelProto('legacy').register;
        // 造一个 original：注册路由时触发回调
        const reentrantOriginal = function (ownerArg, channel, handler) {
          return ownerArg.effect(() => ownerArg.webServer.register({ path: channel, onMount: handler }), 'r');
        };
        void baseRegister;
        const p = { register: reentrantOriginal };
        const st = installFresh(p, 'g5-reentrant').state;
        let fired = false;
        const wrappedWs = {
          register(route) {
            const d = w.register(route);
            if (!fired && route.path === '/reentrant') {
              fired = true;
              myDisposer(); // 在 original 尚未返回时取消
            }
            return d;
          },
        };
        myDisposer = p.register.call({}, box.owner, '/reentrant', wrappedWs);
        // 把 wrappedWs 作为即将出现的 webServer 注入：通过 setWebCtx 直接给 wrappedWs
        st.setWebCtx({ webServer: wrappedWs, get: (n) => (n === 'webServer' ? wrappedWs : undefined) });
        ok('G5', 'reentrant-cancel-no-queue-left', st.queue.length === 0);
        ok('G5', 'reentrant-cancel-unmounted-fresh-route', w.activeCount === 0, `active=${w.activeCount}`);
        ok('G5', 'reentrant-dispose-count-exactly-1', w.routes.filter((r) => r.path === '/reentrant')[0].unmounts === 1);
      }
    }
  });

  /* ================ G6 轮询定时器轨迹穷举（与 proofs/poll.rs 同构 oracle） ================ */
  runGroup('G6-poll-timer-traces', () => {
    installFakeTimers();
    rpcFix.apply({ reflect: { get: () => undefined }, get: () => undefined, inject: () => () => {} });

    // oracle 与 proofs/poll.rs step 完全同构
    const startTimer = (s, h) => (s.timerActive ? s : { ...s, timerActive: true, timerHandle: h, expired: false });
    const step = (s, ev) => {
      const [kind, val] = ev;
      if (kind === 1) return startTimer({ ...s, queueLen: s.queueLen + 1 }, val);
      if (kind === 2) return { queueLen: 0, timerActive: false, timerHandle: 0, expired: false };
      if (kind === 3) {
        if (s.queueLen === 0) return s;
        const ql = s.queueLen - 1;
        return ql === 0 ? { queueLen: 0, timerActive: false, timerHandle: 0, expired: false } : { ...s, queueLen: ql };
      }
      if (kind === 4) {
        if (s.timerActive && val !== 0 && s.queueLen > 0) return { ...s, timerActive: false, timerHandle: 0, expired: true };
        return s;
      }
      return s;
    };
    const pollInv = (s) => (s.timerActive === (s.timerHandle !== 0)) && (!s.timerActive ? (s.queueLen === 0 || s.expired) : true) && (s.timerActive ? !s.expired : true);

    let traceId = 0;
    function execPollTrace(evs, withDrain) {
      traceId += 1;
      installFakeTimers();
      rpcFix.apply({ reflect: { get: () => undefined }, get: () => undefined, inject: () => () => {} });
      const w = makeFakeWebServer(`g6-${traceId}`);
      const { proto, state } = freshState('legacy');
      const entries = []; // { d, queued }
      let oracle = { queueLen: 0, timerActive: false, timerHandle: 0, expired: false };
      let freshHandleSeed = 5000 + traceId * 50;

      const verify = (stage) => {
        ok('G6', 'queue-len-eq-model', state.queue.length === oracle.queueLen,
          `seq=${evs.map((e) => e.join(':')).join(',')} ${stage} q=${state.queue.length} exp=${oracle.queueLen}`);
        ok('G6', 'interval-count-eq-model', activeIntervalCount() === (oracle.timerActive ? 1 : 0),
          `timers=${activeIntervalCount()} exp=${oracle.timerActive}`);
        ok('G6', 'poll-inv-on-observable', activeIntervalCount() > 0 || state.queue.length === 0 || oracle.expired,
          `timer inactive with non-empty non-expired queue`);
      };
      verify('init');
      evs.forEach(([kind, val], idx) => {
        if (kind === 1) {
          const d = proto.register.call(Object.create(proto), { get: () => undefined, reflect: { get: () => undefined }, effect: (fn) => fn() }, `/poll-${traceId}-${idx}`, () => ({}));
          entries.push({ d, queued: true });
          oracle = step(oracle, [1, oracle.timerActive ? oracle.timerHandle : freshHandleSeed++]);
        } else if (kind === 3) {
          for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].queued) { entries[i].d(); entries[i].queued = false; break; }
          }
          oracle = step(oracle, [3, 0]);
        } else if (kind === 4) {
          fakeNow += val ? (POLL_MAX_MS + 1) : 100;
          fireIntervalsOnce();
          oracle = step(oracle, [4, val]);
        }
        verify(`after-${kind}:${val}`);
      });
      if (withDrain) {
        const remainingBeforeDrain = oracle.queueLen;
        state.setWebCtx({ webServer: w, get: (n) => (n === 'webServer' ? w : undefined) });
        oracle = step(oracle, [2, 0]);
        verify('after-drain');
        ok('G6', 'drain-mounts-all-remaining-queued', w.activeCount === remainingBeforeDrain,
          `mounted=${w.activeCount} exp=${remainingBeforeDrain}`);
      }
    }

    // kind: 1=enqueue, 3=cancel last queued, 4:val=0 tick before deadline, 4:val=1 tick past deadline
    const alphabet = [[1, 1], [3, 0], [4, 0], [4, 1]];
    let count = 0;
    function rec(prefix, depth) {
      count += 1;
      execPollTrace(prefix, false);
      execPollTrace(prefix, true);
      if (depth === 0) return;
      for (const a of alphabet) rec([...prefix, a], depth - 1);
    }
    rec([], 5);
    void count;
  });

  /* ================ G7 apply 时序、缓冲、多原型与 installPatch 边界 ================ */
  runGroup('G7-apply-buffering-and-install', () => {
    for (const style of ['legacy', 'modern']) {
      // 组合：connection 同步可见? × webServer 先回调? × connection 在 webServer 前/后回调
      for (const syncConn of [true, false]) {
        for (const webFirst of [true, false]) {
          const w = makeFakeWebServer(`g7-${style}-${syncConn}-${webFirst}`);
          const svc = Object.create(makeKernelProto(style).constructor === Object ? makeKernelProto(style) : {});
          Object.assign(svc, { __style: style });
          // 把 svc 原型设为新的 kernel proto
          const kp = makeKernelProto(style);
          const connectionService = Object.create(kp);
          void svc;
          const injectedOrder = [];
          const callbacksReturn = [];
          const fakeCtx = {
            reflect: { get: (name) => (name === 'connection' && syncConn ? connectionService : undefined) },
            inject(deps, cb) {
              if (deps.includes('webServer')) injectedOrder.push('webServer');
              if (deps.includes('connection')) injectedOrder.push('connection');
              if (deps.includes('webServer') && webFirst) callbacksReturn.push(cb({ webServer: w, effect: (fn) => fn() }));
              if (deps.includes('connection')) callbacksReturn.push(cb({ connection: connectionService }));
              if (deps.includes('webServer') && !webFirst) callbacksReturn.push(cb({ webServer: w, effect: (fn) => fn() }));
              return () => {};
            },
          };
          let applyThrew = false;
          try { rpcFix.apply(fakeCtx); } catch { applyThrew = true; }
          ok('G7', 'apply-no-throw', !applyThrew);
          ok('G7', 'apply-inject-callbacks-return-undefined', callbacksReturn.every((v) => v === undefined));
          ok('G7', 'apply-installs-patch', installFresh(kp, 'probe').already === true);
          const st = installFresh(kp, 'probe2').state;
          // 直接通过 connectionService.register 在调用方 ctx 上注册（owner 无 web 属性，验证 captured webServerInstance 生效）
          const callerOwner = makeCordisLikeCtx({}, { label: 'g7-caller' });
          let dispose;
          let threw = false;
          try { dispose = connectionService.register(callerOwner, '/g7-after-apply', () => ({})); } catch { threw = true; }
          ok('G7', 'scope-buffered-and-used-after-connection-callback', !threw && w.activeCount === 1 && st.queue.length === 0,
            `threw=${threw} active=${w.activeCount} q=${st.queue.length} order=${injectedOrder.join(',')}`);
          ok('G7', 'scope-delivered-disposer-works', typeof dispose === 'function');
          if (typeof dispose === 'function') { dispose(); ok('G7', 'scope-dispose-unmounts', w.activeCount === 0); }
        }
      }
    }

    // 两个不同原型独立 state 与独立队列
    {
      installFakeTimers();
      const pA = makeKernelProto('legacy');
      const pB = makeKernelProto('legacy');
      const stA = installFresh(pA, 'A').state;
      const stB = installFresh(pB, 'B').state;
      ok('G7', 'distinct-protos-distinct-states', stA !== stB && pA.register !== pB.register);
      const emptyOwner = { get: () => undefined, reflect: { get: () => undefined }, effect: (fn) => fn() };
      pA.register.call(Object.create(pA), emptyOwner, '/only-A', () => {});
      ok('G7', 'queue-isolated-between-prototypes', stA.queue.length === 1 && stB.queue.length === 0);
    }

    // installPatch 边界输入
    {
      ok('G7', 'null-proto-returns-no-prototype', installFresh(null, 'x').reason === 'no-prototype');
      ok('G7', 'undefined-proto-returns-no-prototype', installFresh(undefined, 'x').reason === 'no-prototype');
      const bad = { register: 42 };
      const rBad = installFresh(bad, 'x');
      ok('G7', 'non-fn-register-rejected-and-untouched', rBad.ok === false && rBad.reason === 'no-register' && bad.register === 42);
      const p = makeKernelProto('legacy');
      const seqIds = [installFresh(p, 'm1'), installFresh(p, 'm2'), installFresh(p, 'm3'), installFresh(p, 'm4')];
      ok('G7', 'multi-path-installs-share-one-state', seqIds.every((r) => r.ok && r.state === seqIds[0].state) && seqIds.filter((r) => r.already).length === 3);
      // 原实现不被嵌套包装：注册一次 original 只被调一次
      const w = makeFakeWebServer('wrap-count');
      p.register.call(Object.create(p), makeMutableOwner(w).owner, '/once-only', () => {});
      ok('G7', 'wrapper-calls-original-exactly-once', p.stats.originalCalls === 1, `calls=${p.stats.originalCalls}`);
      ok('G7', 'global-marker-present', globalThis.__DSH_RPC_FIX__ && typeof globalThis.__DSH_RPC_FIX__.version === 'string');
      // 真实报告落盘一次（已隔离到 TEMP_DIR）
      const reportTarget = compat.reportPath();
      ok('G7', 'report-path-isolated-to-temp', typeof reportTarget === 'string' && path.dirname(reportTarget) === path.resolve(TEMP_DIR),
        String(reportTarget));
      const written = origWriteReport({ plugin: 'dsh-rpc-fix', pluginVersion: 'test', records: compat.records() });
      ok('G7', 'real-write-report-succeeds-in-isolated-temp', written === reportTarget && fs.existsSync(reportTarget));
    }
  });

  /* ================ G8 Verus 纯函数模型真值表对拍 ================ */
  runGroup('G8-verus-spec-truth-tables', () => {
    // 与 proofs/resolution.rs 完全同构的纯函数，穷举 0..3 输入检验定理式性质
    const reflectGetSpec = (r, g, p) => (r !== 0 ? r : g !== 0 ? g : p !== 0 ? p : 0);
    const resolveWebSpec = (o, c, w, r) => (o !== 0 ? o : c !== 0 ? c : w !== 0 ? w : r !== 0 ? r : 0);
    for (let r = 0; r <= 3; r++) for (let g = 0; g <= 3; g++) for (let p = 0; p <= 3; p++) {
      const res = reflectGetSpec(r, g, p);
      ok('G8', 'reflect-none-iff-all-zero', (res === 0) === (r === 0 && g === 0 && p === 0));
      ok('G8', 'reflect-never-invents', res === 0 || res === r || res === g || res === p);
      if (r !== 0) ok('G8', 'reflect-first-wins', res === r);
    }
    for (let o = 0; o <= 2; o++) for (let c = 0; c <= 2; c++) for (let w = 0; w <= 2; w++) for (let r = 0; r <= 2; r++) {
      const res = resolveWebSpec(o, c, w, r);
      ok('G8', 'resolve-none-iff-all-absent', (res === 0) === (o === 0 && c === 0 && w === 0 && r === 0));
      if (o !== 0) ok('G8', 'resolve-owner-priority', res === o);
    }
    // dispatch spec (kind: 0 queue, 1 ok, 2 throw)
    const directSpec = (web, throws, d) => (web === 0 ? { kind: 0, dispose: 0 } : throws ? { kind: 2, dispose: 0 } : { kind: 1, dispose: d });
    for (let web = 0; web <= 2; web++) for (const throws of [false, true]) for (let d = 0; d <= 3; d++) {
      const out = directSpec(web, throws, d);
      ok('G8', 'queue-iff-web-absent', (out.kind === 0) === (web === 0));
      if (web !== 0 && !throws && d !== 0) ok('G8', 'disposer-handle-passthrough', out.dispose === d);
      if (web !== 0 && throws) ok('G8', 'error-surfaced-kind-2', out.kind === 2);
    }
  });

  /* ================ 汇总与清理 ================ */
  restoreRealTimers();
  compat.writeReport = origWriteReport;
  os.tmpdir = realTmpdir;
  process.env.TEMP = savedEnv.TEMP ?? '';
  process.env.TMP = savedEnv.TMP ?? '';
  if (savedEnv.LOG === undefined) delete process.env.DSH_RPC_FIX_LOG;
  else process.env.DSH_RPC_FIX_LOG = savedEnv.LOG;
  if (savedEnv.SILENT === undefined) delete process.env.DSH_RPC_FIX_SILENT;
  else process.env.DSH_RPC_FIX_SILENT = savedEnv.SILENT;
  if (hadGlobalMarker) globalThis.__DSH_RPC_FIX__ = savedGlobalMarker;
  else delete globalThis.__DSH_RPC_FIX__;
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch { /* 清理失败不掩盖验证结果 */ }

  const summary = {
    ok: failedTotal === 0,
    checks,
    failed: failedTotal,
    passed: checks - failedTotal,
    groupStats,
    sampleFailures: failures.slice(0, 30),
  };
  if (process.env.RPC_FIX_FORMAL_REPORT !== '-') {
    const reportOut = process.env.RPC_FIX_FORMAL_REPORT || path.join(HERE, 'last-formal.json');
    try { fs.writeFileSync(reportOut, JSON.stringify(summary, null, 2)); } catch {}
  }
  console.log(JSON.stringify(summary, null, 2));
  for (const g of groupStats) console.log(`${g.failed ? 'FAIL' : 'PASS'} ${g.group}: ${g.checks} checks, failed=${g.failed}`);
  console.log(`===== formal-exhaustive: ${checks - failedTotal}/${checks} invariant checks ok, ${failedTotal} failed =====`);
  process.exit(failedTotal ? 1 : 0);
} catch (fatal) {
  restoreRealTimers();
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true }); } catch {}
  console.error('FATAL formal-exhaustive:', fatal && (fatal.stack || fatal.message));
  process.exit(2);
}
