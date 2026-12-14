import { simulate, tenants } from '../../src/scenario.js';
import { createSandbox, tickMs } from './sandbox.js';

const el = id => document.getElementById(id);
const count = n => n.toLocaleString('en-US');
const seconds = ticks => (ticks * tickMs / 1000).toFixed(2) + ' s';
const duration = ms => ms >= 60000 ? Math.floor(ms / 60000) + 'm ' + (ms % 60000) / 1000 + 's' : ms / 1000 + 's';

function node(tag, text, className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function compare(settings) {
  const { fifo, fairslot, total, workers } = simulate(settings);
  [fifo, fairslot].forEach(({ first_24 }, i) => {
    el('track-' + i).replaceChildren(...first_24.map((id, n) => {
      const segment = node('span', id[0].toUpperCase(), id);
      segment.title = `#${n + 1} · ${tenants.find(t => t.id === id).name}`;
      segment.setAttribute('aria-label', segment.title);
      return segment;
    }));
  });
  if (!el('rows')) {
    el('summary').textContent = 'All four tenants start in the first wave with FairSlot. Under FIFO, the first small tenant waits ' +
      duration(fifo.tenants[1].first_ms) + ' for a slot.';
    return;
  }
  el('summary').textContent = `${count(total)} jobs · ${workers} worker slot${workers === 1 ? '' : 's'} · weights ${settings.weights.join(' / ')}`;
  el('rows').replaceChildren(...fairslot.tenants.map((t, i) => {
    const baseline = fifo.tenants[i];
    const tr = document.createElement('tr');
    tr.append(node('th', t.name, t.id), node('td', count(t.count)));
    for (const key of ['first_ms','p95_ms']) {
      tr.append(node('td', duration(baseline[key])), node('td', duration(t[key]), t[key] < baseline[key] ? 'better' : ''));
    }
    return tr;
  }));
}

function initLab() {
  const form = el('settings');
  function run() {
    const data = new FormData(form);
    compare({ bulk: Number(data.get('bulk')), workers: Number(data.get('workers')),
      weights: tenants.map(t => Number(data.get(t.id))) });
    el('changes').textContent = '';
  }
  form.addEventListener('input', () => { el('changes').textContent = 'Run again to apply changes.'; });
  form.addEventListener('submit', event => { event.preventDefault(); run(); });
  // A native reset restores the fields after dispatching the event.
  form.addEventListener('reset', () => requestAnimationFrame(run));
  run();
}

function initDemo() {
  let sim, timer, selected;
  const slots = el('slots');
  const play = el('play');
  const speed = el('speed');
  const history = el('history');

  function draw() {
    const { jobs, workers, queues, completed, time, fault } = sim.state;
    const finished = completed === jobs.length;
    if (finished) pause();
    play.textContent = timer ? 'Ⅱ Pause' : finished ? 'Run again' : time ? '▶ Resume' : '▶ Run workload';
    el('step').disabled = Boolean(timer) || finished;
    el('crash').disabled = Boolean(fault) || !workers.some(w => w.job);
    slots.disabled = time > 0;
    const leased = queues.reduce((n, q) => n + q.running, 0);
    [jobs.length - completed - leased, leased, completed, seconds(time)].forEach((v,i) => {
      el('stat' + i).textContent = v;
    });
    const feedback = finished ? 'All 115 jobs completed. ' : '';
    if (fault) {
      const { job, worker, expires, reclaimed, at } = fault;
      const message = reclaimed ? `Job #${job.id} reclaimed after ${seconds(reclaimed - at)}.${job.status === 'succeeded' ? ' Retry succeeded.' : ''}`
        : job.status === 'leased' ? `Job #${job.id} lease expires in ${seconds(expires - time)}.`
        : job.status === 'backoff' ? 'Lease expired. Waiting for retry.' : 'Retry queued for a free slot.';
      el('feedback').textContent = feedback + `Worker ${worker} offline. ` + message;
    } else {
      el('feedback').textContent = feedback || (time ? 'Simulate a crash to follow the abandoned job. Reset to change the worker count.'
        : 'Run continuously or step through the scheduler one tick at a time.');
    }
    el('queues').replaceChildren(...queues.map(q => {
      const row = node('div', '', 'line ' + q.id);
      const meter = document.createElement('progress');
      meter.max = q.size;
      meter.value = q.completed;
      meter.setAttribute('aria-label', q.name + ' completed');
      row.append(node('b', q.name), meter, node('span', `${q.completed}/${q.size} done`));
      return row;
    }));
    el('workers').replaceChildren(...workers.map(w => {
      const row = node('div', '', 'line');
      row.append(node('b', 'Worker ' + w.id), node('span', w.job ? `${w.job.tenant} · #${w.job.id}` : w.online ? 'Idle' : 'Offline',
        w.job?.tenant ?? (w.online ? '' : 'offline')));
      return row;
    }));
    if (history.childElementCount !== sim.state.history.length) {
      const newEntries = sim.state.history.slice(0, sim.state.history.length - history.childElementCount);
      const followLatest = history.scrollTop === 0 && !history.contains(document.activeElement);
      history.prepend(...newEntries.map(({ job, worker, at }) => {
        const item = node('button', '', job.tenant);
        item.append(node('b', '#' + job.id + ' · ' + job.tenant), node('span', 'Worker ' + worker), node('span', seconds(at)));
        item.dataset.job = job.id;
        return item;
      }));
      if (followLatest) history.scrollTop = 0;
    }
    const job = selected || sim.state.history[0]?.job;
    for (const item of history.children) item.setAttribute('aria-pressed', String(Number(item.dataset.job) === job?.id));
    el('inspect').textContent = job ? `Job #${job.id} · ${job.status}` : 'Job inspection';
    el('events').replaceChildren(...(job ? job.events.map(event => {
      const li = node('li', event.message);
      li.prepend(node('b', seconds(event.at)));
      return li;
    }) : [node('li', 'Run a workload to see why each job was selected.')]));
  }

  function pause() {
    clearInterval(timer);
    timer = null;
  }
  function tick() { sim.advance(); draw(); }
  function start() {
    pause();
    timer = setInterval(tick, tickMs / Number(speed.value));
    if (!sim.state.time) tick();
    else draw();
  }
  function reset() {
    pause();
    selected = null;
    history.replaceChildren();
    sim = createSandbox(Number(slots.value));
    draw();
  }
  play.onclick = () => {
    if (timer) { pause(); draw(); return; }
    if (sim.state.completed === sim.state.jobs.length) reset();
    start();
  };
  el('step').onclick = tick;
  el('clear').onclick = reset;
  slots.onchange = reset;
  speed.onchange = () => { if (timer) start(); };
  el('crash').onclick = () => {
    if (sim.crash()) selected = sim.state.fault.job;
    draw();
  };
  history.onclick = (event) => {
    const item = event.target.closest('button');
    if (item) { selected = sim.state.jobs[Number(item.dataset.job) - 1]; draw(); }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && timer) { pause(); draw(); }
  });
  reset();
}

if (document.body.dataset.page === 'home') {
  compare();
  const svg = document.querySelector('.diagram svg');
  const motion = document.querySelector('.motion');
  function toggle(paused) {
    if (paused) svg.pauseAnimations();
    else svg.unpauseAnimations();
    motion.textContent = paused ? '▶' : 'Ⅱ';
    motion.setAttribute('aria-label', paused ? 'Play diagram' : 'Pause diagram');
  }
  toggle(matchMedia('(prefers-reduced-motion: reduce)').matches);
  motion.onclick = () => toggle(!svg.animationsPaused());
}
if (el('settings')) initLab();
if (el('slots')) initDemo();
