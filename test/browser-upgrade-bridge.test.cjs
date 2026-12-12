'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { registerBridges } = require('../lib/main/bridges');

// Use main.js's actual config adapter: a complete test double previously hid
// the missing saveConfig dependency in production's "always" approval path.
function productionBridgeConfig(store) {
  const main = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = main.indexOf('const bridges = registerBridges(');
  assert.ok(start >= 0, 'production bridge registration exists');
  const registration = main.slice(start, main.indexOf('\n});', start));
  const adapter = registration.match(/configStore:\s*(\{[\s\S]*?\}),\s*modelState:/);
  assert.ok(adapter, 'production bridge config adapter exists');
  return vm.runInNewContext(`(${adapter[1]})`, { configStore: store });
}

// Exercise the real renderer gate after the main-process approval, with stale UI config.
function fixture() {
  const source = fs.readFileSync(require.resolve('../renderer/renderer.js'), 'utf8');
  const start = source.indexOf('async function executeBrowserAgentCommand(');
  const end = source.indexOf('\napi.onBrowserAgentCommand', start);
  const runs = new Map([['a', {}], ['b', {}]]), pending = new Map();
  let config = { browser: { acceptanceLevel: 'quick' } }, decision = 'once';
  const savedConfigs = [];
  const controller = { id: 'tab', agentControlActive: true, agentRunId: 'a', agent: { acceptanceRisk: async () => ({ writeForm: true }) } };
  const sandbox = {
    state: { config: { browser: { acceptanceLevel: 'quick' } } },
    findRunCtxByRunId: id => runs.has(id) ? { sessionId: id } : null,
    agentPermissionRequest: null, agentQuestionRequest: null,
    requestAgentPermission: async () => ({ decision }),
    blockedAgentBrowserRuns: new Map(), getAgentBrowserController: id => ({ ...controller, agentRunId: id }),
    setTimeout: fn => { /* Risk resolves immediately; no real timer needed. */ }
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  const win = { isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false, send: async (_channel, message) => {
    const result = await sandbox.executeBrowserAgentCommand(message);
    const p = pending.get(message.requestId);
    clearTimeout(p.timer); pending.delete(message.requestId); p.resolve(result);
  } } };
  const bridge = registerBridges({ app: new EventEmitter() }, {
    browserHelpers: {}, BROWSER_AGENT_BRIDGE_ACTIONS: new Set(['request_acceptance_upgrade', 'status']),
    configStore: productionBridgeConfig({ loadConfig: () => config, saveConfig: value => {
      savedConfigs.push(structuredClone(value));
      config = value;
    } }),
    resourceLocks: { withLock: (_key, _mode, _options, execute) => execute() },
    browserAgentToolClaims: new Map(), openCodeActiveRuns: runs, browserAgentBridgePending: pending,
    getMainWindow: () => win, isMainRendererReady: () => true
  });
  return { set decision(value) { decision = value; }, config, savedConfigs,
    child: id => bridge.registerDelegatedBrowserRun('a', id),
    approve: (id = 'a') => bridge.dispatchBrowserAgentCommand('request_acceptance_upgrade', { yan_run_id: id, reason: 'Test form' }),
    check: (id = 'a', extra = {}) => bridge.dispatchBrowserAgentCommand('status', { yan_run_id: id, purpose: 'frontend_acceptance', ...extra }) };
}
test('once reaches renderer risk gate and remains scoped to the approved run', async () => {
  const f = fixture();
  assert.equal((await f.check('a', { yan_acceptance_rigorous_allowed: true })).code, 'BROWSER_ACCEPTANCE_APPROVAL_REQUIRED');
  assert.equal((await f.approve()).scope, 'current_run');
  assert.equal(f.savedConfigs.length, 0);
  assert.equal((await f.check()).ok, true);
  assert.equal((await f.check('b')).code, 'BROWSER_ACCEPTANCE_APPROVAL_REQUIRED');
});
test('always reaches another run despite stale renderer config; revocation blocks new grants', async () => {
  const f = fixture(); f.decision = 'always';
  assert.equal((await f.approve()).scope, 'always');
  assert.equal(f.config.browser.acceptanceUpgradeAlways, true);
  assert.deepEqual(f.savedConfigs, [{ browser: { acceptanceLevel: 'quick', acceptanceUpgradeAlways: true } }]);
  assert.equal((await f.check('b')).ok, true);
  f.config.browser.acceptanceUpgradeAlways = false;
  assert.equal((await f.check('b')).code, 'BROWSER_ACCEPTANCE_APPROVAL_REQUIRED');
});
test('denial keeps the renderer risk gate closed', async () => {
  const f = fixture(); f.decision = 'deny';
  assert.equal((await f.approve()).code, 'BROWSER_ACCEPTANCE_UPGRADE_DENIED');
  assert.equal(f.savedConfigs.length, 0);
  assert.equal((await f.check()).code, 'BROWSER_ACCEPTANCE_APPROVAL_REQUIRED');
});

test('a delegated browser uses the desktop approval window and keeps its grant scoped to the child', async () => {
  const f = fixture();
  f.child('child');
  assert.equal((await f.approve('child')).scope, 'current_run');
  assert.equal((await f.check('child')).ok, true);
  assert.equal((await f.check('a')).code, 'BROWSER_ACCEPTANCE_APPROVAL_REQUIRED');
});
