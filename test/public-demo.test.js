import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { issueCredential, parseCredentials } from '../src/auth.js';
import { publicSite } from '../src/public-site.js';
import { simulate } from '../src/scenario.js';
import { startCoordinator } from '../src/server.js';
import { createSandbox } from '../web/public/sandbox.js';

test('Pages build is self-contained under a project subpath and excludes operator assets', () => {
  const files = publicSite();
  const root = 'https://example.org/Fairslot/';
  assert.deepEqual([...files.keys()].sort(), [
    'demo/index.html', 'docs/index.html', 'index.html', 'lab/index.html', 'performance/index.html',
    'src/cost-study.js', 'src/cost.js', 'src/lab.js', 'src/policy.js', 'src/scenario.js',
    'web/public/charts.css', 'web/public/charts.js', 'web/public/cost-lab.js',
    'web/public/geist-LICENSE.txt', 'web/public/geist.woff2',
    'web/public/lab-worker.js', 'web/public/lab.css', 'web/public/lab.js',
    'web/public/main.js', 'web/public/mark.svg', 'web/public/preview.jpg', 'web/public/recording.js', 'web/public/replay.js',
    'web/public/sandbox.js', 'web/public/theme.css', 'web/public/ui.css',
  ]);
  for (const [name, body] of files) {
    if (name.endsWith('.jpg')) {
      assert.equal(body.readUInt16BE(0), 0xffd8);
      continue;
    }
    if (name.endsWith('.woff2')) {
      assert.equal(body.subarray(0, 4).toString(), 'wOF2');
      continue;
    }
    const source = body.toString();
    if (name.endsWith('.html')) assert.match(source, /property="og:image" content="https:.*preview\.jpg"/);
    assert.doesNotMatch(source, /\/api\/|href="\/console|FAIRSLOT_|\bfetch\(/);
    for (const [, ref] of source.matchAll(/(?:href="|src="|from ')([^"']+)["']/g)) {
      if (ref.startsWith('https://github.com/') || ref.startsWith('#')) continue;
      const absolute = new URL(ref, root + name).href;
      assert.ok(absolute.startsWith(root), absolute);
      const path = absolute.slice(root.length).split('#')[0];
      assert.ok(files.has(!path || path.endsWith('/') ? path + 'index.html' : path), absolute);
    }
  }
});

test('public pages never grant access to the scoped coordinator', async t => {
  const operator = issueCredential('operator', 'test');
  const server = startCoordinator({ port: 0, filename: ':memory:', log: () => {},
    credentials: parseCredentials([operator.credential]) });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const request = (path, init) => fetch(`http://127.0.0.1:${server.address().port}` + path, init);
  for (const path of ['/', '/lab', '/lab/', '/demo', '/demo/', '/docs', '/docs/', '/console', '/src/policy.js']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    if (path === '/console') assert.match(await response.text(), /Unlock the console/);
    else assert.doesNotMatch(await response.text(), /Operator API key/);
  }
  for (const path of ['/api/dashboard', '/api/lab', '/api/metrics', '/metrics', '/src/auth.js', '/src/server.js']) {
    assert.equal((await request(path)).status, 401);
  }
  assert.equal((await request('/api/demo', { method: 'POST' })).status, 401);
  const dashboard = await request('/api/dashboard', { headers: { Authorization: 'Bearer ' + operator.key } });
  assert.equal((await dashboard.json()).counts.queued, 0);
});

test('lab weights change FairSlot only, with bounded input and no cross-run state', () => {
  const baseline = simulate({ bulk: 500 });
  const weighted = simulate({ bulk: 500, weights: [4,1,1,1] });
  assert.deepEqual(weighted.fifo, baseline.fifo);
  // Three full cycles of 4:1:1:1, before the partial fourth cycle.
  assert.equal(weighted.fairslot.first_24.slice(0, 21).filter(id => id === 'northstar').length, 12);
  assert.deepEqual(simulate({ bulk: 500 }), baseline);
  for (const settings of [{ workers: 0 }, { bulk: 200001 }, { weights: [1,1,0,1] }, { weights: [1] }]) {
    assert.throws(() => simulate(settings), RangeError);
  }
});

test('sandbox respects tenant slots and recovers a single crash even on the final job', () => {
  for (const slots of [2,3,4,5,6]) {
    for (const at of ['first','last','none']) {
      const { state, advance, crash } = createSandbox(slots);
      assert.equal(crash(), false);
      while (state.completed < 115 && state.time < 600) {
        advance();
        if (at === 'first' && state.time === 1 || at === 'last' && state.dispatches === 115 && !state.fault) {
          assert.equal(crash(), true);
          assert.equal(crash(), false);
        }
        for (const q of state.queues) {
          assert.ok(q.running <= q.max_running && q.running >= 0);
          assert.equal(q.running, state.jobs.filter(j => j.tenant === q.id && ['leased', 'running'].includes(j.status)).length);
        }
        const active = state.workers.map(w => w.job).filter(Boolean);
        assert.equal(new Set(active).size, active.length);
      }
      assert.equal(state.completed, 115);
      assert.ok(state.jobs.every(j => j.status === 'succeeded'));
      assert.equal(state.dispatches, at === 'none' ? 115 : 116);
      if (at !== 'none') {
        const { job, worker, reclaimed, expires } = state.fault;
        assert.ok(reclaimed >= expires + 2);
        const claims = state.history.filter(entry => entry.job === job);
        assert.equal(claims.length, 2);
        assert.notEqual(claims[0].worker, worker);
        assert.match(job.events.at(-1).message, /completed/);
      }
    }
  }
});
