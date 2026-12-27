/**
 * dsh-rpc-fix / tests/race.test.mjs — 真实内核启动竞态与生命周期回归测试
 *
 * 跑法（需要能读取 asar 内核的 Electron-as-Node；普通 Node 会明确 SKIP 退出 0）：
 *   pwsh -File ../dsh-compat/tools/run-node.ps1 tests/race.test.mjs
 * 可用 DSH_CONNECTION_MODULE 覆盖内核模块 URL。
 *
 * 覆盖内核：0.1.5（owner.webServer 属性读）与 0.3.0-rc.x（owner.get('webServer')）。
 * 断言真实 Cordis 语义：ctx.get / ctx.reflect.get 不要求 inject；ctx.effect 在目标 ctx 上同步执行。
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const ISOLATED_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rpc-fix-race-'));
process.env.TEMP = ISOLATED_TMP;
process.env.TMP = ISOLATED_TMP;
process.env.DSH_RPC_FIX_LOG ||= path.join(ISOLATED_TMP, 'dsh-rpc-fix.test.log');
// compat.cjs 通过 os.tmpdir() 定位报告，重定向避免覆盖真实报告
const origTmpdir = os.tmpdir;
os.tmpdir = () => ISOLATED_TMP;

const KERNEL_URL =
  process.env.DSH_CONNECTION_MODULE ??
  'file:///<dsh-desktop>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-connection/lib/index.js';

const results = [];
function check(title, fn) {
  try {
    fn();
    results.push({ ok: true, title });
  } catch (err) {
    results.push({ ok: false, title, detail: (err && err.stack) || (err && err.message) || String(err) });
  }
}

/**
 * Cordis 4 语义夹具：
 *  - `ctx.get(name)` / `ctx.reflect.get(name)` 绕过 inject 声明直接读 store；
 *  - 直接属性读未声明服务抛 `without inject`；
 *  - `ctx.effect(fn)` 在当前 ctx 上同步执行，返回调用底层 disposer 的幂等 disposer。
 */
function cordisLikeCtx(services = {}, label = 'ctx') {
  const store = { ...services };
  const target = {
    __label: label,
    __effects: 0,
    __lastOwner: null,
    get(name) { return store[name]; },
    effect(fn) {
      this.__effects += 1;
      const inner = fn();
      let done = false;
      return () => { if (done) return; done = true; if (typeof inner === 'function') inner(); };
    },
  };
  target.reflect = { get: (name) => store[name] };
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop);
      if (prop in t) return t[prop];
      if (Object.prototype.hasOwnProperty.call(store, prop)) return store[prop];
      if (prop === 'then') return undefined;
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
    has: (t, prop) => prop in t || Object.prototype.hasOwnProperty.call(store, prop),
  });
}

function makeWebServerHarness(tag) {
  const routes = [];
  return {
    tag,
    routes,
    get activeCount() { return routes.filter((r) => r.active).length; },
    webServer: {
      register(route) {
        const rec = { path: route.path, active: true, unmounts: 0 };
        routes.push(rec);
        return () => { if (!rec.active) return; rec.active = false; rec.unmounts += 1; };
      },
    },
    get(name) { return name === 'webServer' ? this.webServer : undefined; },
    effect(fn) {
      const inner = fn();
      let done = false;
      return () => { if (done) return; done = true; if (typeof inner === 'function') inner(); };
    },
  };
}

let kernel;
try {
  kernel = await import(KERNEL_URL);
} catch (err) {
  console.log(`SKIP 内核模块不可读（需 Electron asar 环境）：${(err && err.message) || err}`);
  try { fs.rmSync(ISOLATED_TMP, { recursive: true, force: true }); } catch {}
  process.exit(0);
}
const HostConnectionService = kernel.HostConnectionService;
assert.equal(typeof HostConnectionService, 'function', 'HostConnectionService export missing');
const originalRegister = HostConnectionService.prototype.register;
assert.equal(typeof originalRegister, 'function', 'prototype.register missing');

const rpcFix = await import('../lib/index.js');
const { installPatch, stateOf } = rpcFix.__internals;

// ── 1. 补丁前：webServer 未提供时原实现必失败（0.1.5 inject 抛错或 0.3.0 显式抛错） ──
check('内核原实现：webServer 未就绪时 register 同步抛错（兼容两代错误文案）', () => {
  const inst = Object.create(HostConnectionService.prototype);
  const ownerCtx = cordisLikeCtx({}, 'unpatched-owner');
  inst.ctx = ownerCtx;
  assert.throws(
    () => originalRegister.call(inst, ownerCtx, '/race-probe-pre', async () => ({ ok: true, value: 1 })),
    /webServer/i,
  );
});

// ── 2. 装上补丁后：webServer 未就绪不抛，排队并返回可取消的 disposer ──
const inst = Object.create(HostConnectionService.prototype);
inst.ctx = cordisLikeCtx({}, 'caller-main');
let state = null;
let queuedDispose = null;
check('安装补丁：installPatch 成功且返回状态', () => {
  const res = installPatch(HostConnectionService.prototype, 'test');
  assert.equal(res.ok, true, `installPatch failed: ${res.reason}`);
  state = res.state ?? stateOf(HostConnectionService.prototype);
  assert.ok(state, 'no patch state');
});

check('竞态场景：webServer 未就绪时 rpc.handle 不抛、排队并返回函数 disposer', () => {
  const before = state.queue.length;
  queuedDispose = inst.rpc.handle('/race-probe', async () => ({ ok: true, value: 1 }));
  assert.equal(typeof queuedDispose, 'function', 'rpc.handle must return a disposer');
  assert.equal(state.queue.length, before + 1, 'registration should be queued');
});

check('幂等：重复安装返回 already 且保持同一状态', () => {
  const again = installPatch(HostConnectionService.prototype, 'test-again');
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(again.state, state, 'state identity must be preserved');
});

// ── 3. webServer 作用域到达：队列落地，effect 仍在调用方 ctx，disposer 可真正卸载 ──
const mainHarness = makeWebServerHarness('main-web');
check('补投：setWebCtx 后队列 flush 落到 webServer，且 effect 归属调用方 ctx 而非补丁 webCtx', () => {
  const callerEffectsBefore = inst.ctx.__effects;
  state.setWebCtx(mainHarness);
  assert.equal(mainHarness.activeCount, 1, `expected 1 active route, got ${mainHarness.activeCount}`);
  assert.equal(mainHarness.routes[0].path, '/race-probe');
  assert.equal(state.queue.length, 0, 'queue should be empty after flush');
  assert.equal(inst.ctx.__effects, callerEffectsBefore + 1, 'route effect must run on caller ctx, not webCtx');
  assert.equal(mainHarness.webServer && typeof mainHarness.webServer.register, 'function');
});

check('排队项落地后调用先前返回的 disposer：路由被真正卸载且幂等', () => {
  assert.equal(typeof queuedDispose, 'function');
  queuedDispose();
  queuedDispose();
  assert.equal(mainHarness.activeCount, 0, 'queued-then-flushed route must be unmounted by disposer');
  assert.equal(mainHarness.routes[0].unmounts, 1, 'host disposer must run exactly once');
});

check('已就绪后：新注册直通、返回原 disposer 且不排队', () => {
  const before = mainHarness.routes.length;
  const callerEffectsBefore = inst.ctx.__effects;
  const dispose = inst.rpc.handle('/race-probe-2', async () => ({ ok: true, value: 2 }));
  assert.equal(typeof dispose, 'function', 'direct registration must return disposer function, not undefined');
  assert.equal(mainHarness.routes.length, before + 1);
  assert.equal(state.queue.length, 0);
  assert.equal(inst.ctx.__effects, callerEffectsBefore + 1);
  dispose();
  assert.equal(mainHarness.activeCount, 0, 'direct route disposed cleanly');
});

check('确定性参数错误不被吞进队列：保留通道 /api 同步抛出且队列为空', () => {
  const qBefore = state.queue.length;
  assert.throws(() => inst.rpc.handle('/api', async () => ({ ok: true })), /channel|reserved|invalid/i);
  assert.equal(state.queue.length, qBefore, 'invalid channel must not enter background queue');
});

// ── 4. v2 回归：webServer 作用域先于 connection 回调到达，且独立新原型完整走 apply ──
check('作用域先到：webServer 回调早于 connection 回调时仍被投递（独立原型）', () => {
  const h = makeWebServerHarness('later-web');
  const laterWebCtx = {
    webServer: h.webServer,
    get: (n) => (n === 'webServer' ? h.webServer : undefined),
    reflect: { get: (n) => (n === 'webServer' ? h.webServer : undefined) },
    effect: (fn) => h.effect(fn),
  };
  function FreshConnection() {}
  FreshConnection.prototype = Object.create(null);
  FreshConnection.prototype.constructor = FreshConnection;
  FreshConnection.prototype.ctx = null;
  FreshConnection.prototype.register = originalRegister;
  Object.defineProperty(FreshConnection.prototype, 'rpc', {
    get() { const owner = this.ctx || caller; return { handle: (ch, hd) => this.register(owner, ch, hd) }; },
  });
  const connectionService = Object.create(FreshConnection.prototype);
  const caller = cordisLikeCtx({}, 'fresh-caller');
  connectionService.ctx = caller;
  const returns = [];
  const fakeCtx = {
    reflect: { get: () => undefined }, // connection 同步期未就绪
    get: () => undefined,
    inject(deps, cb) {
      if (deps.includes('webServer')) returns.push(cb(laterWebCtx)); // 先到
      if (deps.includes('connection')) returns.push(cb({ connection: connectionService })); // 后到
      return () => {};
    },
  };
  rpcFix.apply(fakeCtx);
  for (const value of returns) assert.equal(value, undefined, 'inject callback must return undefined');
  const freshState = stateOf(FreshConnection.prototype);
  assert.ok(freshState, 'fresh proto patched');
  const dispose = connectionService.rpc.handle('/race-probe-3', async () => ({ ok: true, value: 3 }));
  assert.equal(h.activeCount, 1, `expected route on buffered webServer, got ${h.activeCount}`);
  assert.equal(freshState.queue.length, 0);
  assert.equal(caller.__effects >= 1, true, 'effect runs on fresh caller ctx');
  assert.equal(typeof dispose, 'function');
  dispose();
  assert.equal(h.activeCount, 0);
});

// ── 清理隔离临时目录并汇总 ──
os.tmpdir = origTmpdir;
try { fs.rmSync(ISOLATED_TMP, { recursive: true, force: true }); } catch {}

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.title}${r.ok ? '' : `\n     ${r.detail}`}`);
  if (!r.ok) failed += 1;
}
console.log(`===== race.test: ${results.length - failed}/${results.length} ok =====`);
process.exit(failed ? 1 : 0);
