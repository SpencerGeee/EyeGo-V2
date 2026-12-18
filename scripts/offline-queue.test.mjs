// Runs each app's real utils/offlineQueue.ts against a fake phone: an SOS must
// survive a long dead zone and an app kill mid-send, and go out once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const load = (app, store, post) => {
  const src = readFileSync(new URL(`../apps/${app}/utils/offlineQueue.ts`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(src, { compilerOptions: { module: 'commonjs', target: 'es2020', esModuleInterop: true } });
  const fakes = {
    '@react-native-async-storage/async-storage': {
      __esModule: true,
      default: { getItem: async (k) => store[k] ?? null, setItem: async (k, v) => { store[k] = v; } },
    },
    '@eyego/api': { apiClient: { post } },
    '../lib/sentry': { captureException() {} },
  };
  const exports = {};
  const quiet = { log() {}, warn() {}, error() {} };
  new Function('exports', 'require', 'console', outputText)(exports, (m) => fakes[m], quiet);
  return exports.offlineQueue;
};
const left = (store) => Object.values(store).flatMap((v) => JSON.parse(v)).map((a) => a.type);
const settle = async (q) => { do await new Promise((r) => setTimeout(r, 1)); while (q._flushing); };

for (const app of ['rider', 'driver']) {
  test(`${app}: an SOS outlives a long dead zone, then is sent once`, async () => {
    const store = {}; let online = false; const sent = [];
    const q = load(app, store, async (url) => { if (!online) throw new Error('Network Error'); sent.push(url); });
    await q.enqueue('SOS', '/sos', 'POST', { tripId: 't' }); await settle(q);
    await q.enqueue('RATING', '/rating', 'POST', {}); await settle(q);
    for (let i = 0; i < 10; i += 1) await q.flushQueue();
    assert.deepEqual(left(store), ['SOS']); // everything else still gives up
    online = true;
    await q.flushQueue(); await q.flushQueue();
    assert.deepEqual(sent, ['/sos']);
    assert.deepEqual(left(store), []);
  });

  test(`${app}: an SOS is still stored while it is being sent`, async () => {
    const store = {}; let during;
    const q = load(app, store, async () => { during = left(store); });
    await q.enqueue('SOS', '/sos', 'POST', {}); await settle(q);
    assert.deepEqual(during, ['SOS']);
    assert.deepEqual(left(store), []);
  });
}

// packages/ui notice.ts: the one place the apps say "You're offline".
test('the offline notice comes back after another message, and never claims an action was sent', () => {
  const src = readFileSync(new URL('../packages/ui/src/notify/notice.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(src, { compilerOptions: { module: 'commonjs', target: 'es2020' } });
  const n = {};
  new Function('exports', 'require', outputText)(n, () => ({ Platform: { OS: 'ios' } }));

  n.reportNetwork({ offline: true, pending: 0 });
  assert.match(n.currentNotice().message, /offline/);
  n.notifySuccess('Saved');
  assert.equal(n.currentNotice().message, 'Saved');
  n.dismissNotice();
  assert.match(n.currentNotice().message, /offline/);

  n.reportNetwork({ offline: false, pending: 1 });
  assert.equal(n.currentNotice().message, 'Back online. Sending 1 action.');
  n.dismissNotice();
  assert.equal(n.currentNotice(), null);
  n.__resetNotices();
});
