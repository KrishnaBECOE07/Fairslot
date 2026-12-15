import { names, limits, policies, toCSV } from '../../src/lab.js';
import { mountLabViews } from './cost-lab.js';

const presets = {
  'Mixed costs': { workers: 4, rows: [[1200, 2, 1000, 8], [800, 2, 125, 1], [800, 1, 250, 2], [800, 1, 500, 4]] },
  'Noisy neighbor': { workers: 4, rows: [[100000], [500], [300], [200]] },
  'Concurrency caps': { workers: 8, rows: [[400, 4, 500, 2, 1], [600, 2, 250, 1, 4], [800, 1, 250, 1, 4]] },
};
const fields = { count: 'Jobs', weight: 'Weight', duration_ms: 'Duration (ms)', cost: 'Cost', max_running: 'Slot cap' };
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const number = n => format.format(n);
const sample = n => n === 1 ? 'the first dispatch' : `the first ${number(n)} dispatches`;
function duration(ms) {
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return (ms / 1000) + ' s';
  if (ms < 7_200_000) return Math.floor(ms / 60000) + 'm ' + (ms % 60000) / 1000 + 's';
  return number(ms / 3_600_000) + ' h';
}
const percent = n => number(n) + '%';
const gap = n => number(n) + ' pp';
const metricRows = [
  ['P95 queue wait', 'p95_ms', duration], ['Throughput', 'jobs_per_second', n => number(n) + ' jobs/s'],
  ['Worker utilization', 'utilization_pct', percent], ['Service deviation', 'deviation_pp', gap],
  ['Time to finish', 'makespan_ms', duration],
];

export function preset(name) {
  const { workers, rows } = presets[name];
  return { workers, queues: rows.map(([count, weight = 1, duration_ms = 250, cost = 1, max_running = 64]) =>
    ({ count, weight, duration_ms, cost, max_running })) };
}

function table(label, rows) {
  return `<div class="fl-scroll" tabindex="0" role="region" aria-label="${label}">
    <table><thead><tr><th scope="col">${label}</th>${Object.values(policies).map(name =>
      `<th scope="col">${name}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([title, cells]) => `<tr><th scope="row">${title}</th>${cells.map(value =>
      `<td>${value}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

const badge = q => `<span class="fl-name fl-${q.id}">${q.name}</span>`;
const input = (n, key) => `<label><span>${fields[key]}</span><input name="${n}-${key}" type="number"
  aria-label="${names[n]} ${fields[key].toLowerCase()}" min="1" max="${limits[key]}" required></label>`;

function editor() {
  return `<dialog aria-labelledby="fl-edit-title"><form>
    <div class="fl-bar"><h2 id="fl-edit-title">Configure workload</h2>
    <button type="button" id="fl-close" aria-label="Close settings">✕</button></div>
    <div class="fl-group">
      <label>Tenants <select name="size">${names.slice(1).map((_, i) => `<option>${i+2}</option>`).join('')}</select></label>
      <label>Worker slots <input type="number" name="workers" min="1" max="64" required></label>
    </div>
    <p>Duration sets the actual runtime. Cost is the scheduler’s estimate. The slot cap limits simultaneous jobs for one tenant. Set it to 64 to allow the full pool.</p>
    <div class="fl-grid fl-labels" aria-hidden="true"><span>Tenant</span>${Object.values(fields).map(f => `<span>${f}</span>`).join('')}</div>
    ${names.map((name, i) => `<fieldset class="fl-grid" aria-label="${name}">${badge({ name, id: name.toLowerCase() })}
      ${Object.keys(fields).map(key => input(i, key)).join('')}</fieldset>`).join('')}
    <div class="fl-bar fl-apply"><button type="button" id="fl-reset">Reset</button>
      <button class="fl-run">Run comparison →</button></div>
  </form></dialog>`;
}

export function mountLab(container) {
  const root = mountLabViews(container);
  const find = selector => root.querySelector(selector);
  root.innerHTML = `<div class="fl-bar">
    <div class="fl-group" id="fl-presets" role="group" aria-label="Workload presets">
      ${Object.keys(presets).map(name => `<button>${name}</button>`).join('')}
    </div>
    <button class="fl-run" id="fl-edit">Configure workload</button>
  </div>
  <p id="fl-status" role="status"></p>
  <div id="fl-results" hidden>
    <section class="fl-panel">
      <div class="fl-bar"><h2 id="fl-caption"></h2>
        <div class="fl-group" id="fl-chart" role="group" aria-label="Chart">
          <button>Dispatch order</button><button>Service shares</button>
        </div>
      </div>
      <div id="fl-tracks"></div><div class="fl-group" id="fl-key"></div>
      <p class="fl-note" id="fl-insight"></p>
    </section>
    <section class="fl-panel">
      <div class="fl-bar"><h2>Policy comparison</h2>
        <div class="fl-group"><button id="fl-json">Export JSON</button><button id="fl-csv">Export CSV</button></div>
      </div>
      <div id="fl-overall"></div><p id="fl-window"></p>
    </section>
    <section class="fl-panel">
      <div class="fl-bar"><h2>By tenant</h2>
        <select id="fl-metric" aria-label="Tenant metric">
          <option value="p95_ms">P95 queue wait</option><option value="first_ms">First dispatch</option>
          <option value="share_pct">Service share</option>
        </select>
      </div>
      <div id="fl-breakdown"></div>
    </section>
    <details class="fl-panel"><summary>How the comparison works</summary>
      <p>All jobs arrive at time zero in tenant order. A worker slot runs one job to completion. Every policy skips tenants at their cap and sees the same queues. The virtual clock excludes failures, network latency and scheduler overhead.</p>
      <p><b>FIFO</b> takes the earliest eligible job. <b>Round Robin</b> visits each eligible tenant once per cycle. <b>Weighted Round Robin</b> takes up to a tenant’s weight in consecutive jobs per visit. <b>FairSlot</b> picks the lowest virtual service and charges estimated cost divided by weight.</p>
      <p>P95 is the time by which 95% of jobs have started, using nearest rank. Throughput divides completed jobs by time to finish. Utilization measures busy slot time as a percentage of total available slot time.</p>
      <p>The opening sample uses the smaller of 1,000 dispatches and the shortest queue length. Service share uses estimated cost. Its target is each tenant’s weight divided by total weight. Caps can make a target unreachable, and small samples amplify rounding effects.</p>
    </details>
  </div>${editor()}`;

  const dialog = find('dialog');
  const form = find('form');
  const fieldsByName = form.elements;
  const status = find('#fl-status');
  const metric = find('#fl-metric');
  const choices = [...find('#fl-presets').children];
  const views = [...find('#fl-chart').children];
  let report, current, worker, settings;
  let shares = false;

  function drawChart() {
    const { results, settings: { queues, workers }, window_dispatches: size } = report;
    const jobs = results[0].first_24.length;
    find('#fl-caption').textContent = shares ? 'Opening service shares' : `First ${jobs} dispatches`;
    views.forEach((button, i) => button.setAttribute('aria-pressed', String(Boolean(i) === shares)));
    const lines = results.map(r => {
      const segments = shares ? r.tenants.map(t => ({ id: t.id, share: t.share_pct })) : r.first_24;
      return [policies[r.policy], segments];
    });
    if (shares) lines.unshift(['Weight target', results[0].tenants.map(t => ({ id: t.id, share: t.target_pct }))]);
    find('#fl-tracks').innerHTML = lines.map(([label, segments]) => {
      const descriptions = segments.map((s,i) => shares ? `${s.id} · ${percent(s.share)}` :
        `#${i+1} · ${s.id} · ${duration(s.at_ms)} to ${duration(s.finish_ms)}`);
      return `<div class="fl-line"><b>${label}</b><div role="img" aria-label="${descriptions.join(', ')}"
        class="${shares ? 'fl-shares' : 'fl-sequence'}">${segments.map((s,i) =>
          `<span class="fl-${s.id}" title="${descriptions[i]}">${shares
            ? `<b>${percent(s.share)}</b>` : s.id[0].toUpperCase()}</span>`).join('')}</div></div>`;
    }).join('');
    if (shares) {
      find('#fl-tracks').querySelectorAll('.fl-shares').forEach((line, n) => {
        [...line.children].forEach((bar, i) => { bar.style.width = lines[n][1][i].share + '%'; });
      });
    }
    find('#fl-key').innerHTML = queues.map(badge).join('');
    const [fifo, , weighted, fair] = results;
    const last = fifo.tenants.reduce((a, b) => a.first_ms >= b.first_ms ? a : b);
    const sameCost = queues.every(q => q.cost === queues[0].cost);
    const insight = find('#fl-insight');
    if (size < queues.length) {
      insight.textContent = 'The opening sample is too short to give every tenant a turn. Increase the smallest queue to compare shares over more dispatches.';
    } else if (current === 'Concurrency caps') {
      insight.textContent = `Northstar can use just one of ${workers} slots. Its weight target is ${percent(fair.tenants[0].target_pct)}, but its opening service share under FairSlot is ${percent(fair.tenants[0].share_pct)}. Try raising its cap.`;
    } else if (shares || !sameCost) {
      insight.textContent = `Over ${sample(size)}, the largest gap from target is ${gap(weighted.deviation_pp)} for Weighted Round Robin and ${gap(fair.deviation_pp)} for FairSlot.`;
    } else {
      insight.textContent = `${queues.find(q => q.id === last.id).name} starts at ${duration(last.first_ms)} under FIFO and ${duration(fair.tenants.find(t => t.id === last.id).first_ms)} under FairSlot.`;
    }
  }

  function drawTenants() {
    const key = metric.value;
    const share = key === 'share_pct';
    find('#fl-breakdown').innerHTML = table('Tenant', report.settings.queues.map((q, i) => [
      badge(q) + `<small>${share ? percent(report.results[0].tenants[i].target_pct) + ' target' : q.count === 1 ? '1 job' : number(q.count) + ' jobs'}</small>`,
      report.results.map(r => (share ? percent : duration)(r.tenants[i][key])),
    ]));
  }

  function show() {
    const { results, total, settings: { workers, queues }, window_dispatches: size } = report;
    find('#fl-results').hidden = false;
    status.textContent = `${current || 'Custom workload'} · ${number(total)} jobs · ${queues.length} tenants · ${workers} worker slot${workers === 1 ? '' : 's'} · Virtual time`;
    drawChart();
    find('#fl-overall').innerHTML = table('Metric', metricRows.map(([title, key, fmt]) =>
      [title, results.map(r => fmt(r[key]))]));
    find('#fl-window').textContent = `Service deviation is the largest gap between a tenant’s share of estimated cost and its weight target over ${sample(size)}, in percentage points (pp).`;
    drawTenants();
  }

  function run(input, name) {
    worker?.terminate();
    settings = input;
    current = name;
    choices.forEach(b => b.setAttribute('aria-pressed', String(b.textContent === current)));
    status.textContent = 'Running four policies…';
    find('#fl-results').hidden = true;
    const simulation = new Worker(new URL('./lab-worker.js', import.meta.url), { type: 'module' });
    worker = simulation;
    function finish({ report: next, error }) {
      if (worker !== simulation) return;
      simulation.terminate();
      worker = null;
      if (!next) {
        status.textContent = error || 'Simulation unavailable. Reload the page and try again.';
        return;
      }
      report = next;
      show();
    }
    worker.onmessage = event => finish(event.data);
    worker.onerror = () => finish({});
    worker.postMessage(settings);
  }

  function resize() {
    [...form.querySelectorAll('fieldset')].forEach((row, i) => {
      row.disabled = row.hidden = i >= Number(fieldsByName.size.value);
    });
  }
  function load(settings) {
    fieldsByName.workers.value = settings.workers;
    fieldsByName.size.value = settings.queues.length;
    names.forEach((_, i) => {
      const row = settings.queues[i] ?? { count: 500, weight: 1, duration_ms: 250, cost: 1, max_running: 64 };
      for (const key of Object.keys(fields)) fieldsByName[i + '-' + key].value = row[key];
    });
    resize();
  }
  function download(csv) {
    const text = csv ? toCSV(report) : JSON.stringify(report, null, 2);
    const blob = new Blob([text], { type: csv ? 'text/csv;charset=utf-8' : 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'fairslot-lab.' + (csv ? 'csv' : 'json');
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  choices.forEach(b => { b.onclick = () => run(preset(b.textContent), b.textContent); });
  views.forEach((b, i) => { b.onclick = () => { shares = Boolean(i); drawChart(); }; });
  metric.onchange = drawTenants;
  find('#fl-json').onclick = () => download(false);
  find('#fl-csv').onclick = () => download(true);
  fieldsByName.size.onchange = resize;
  find('#fl-close').onclick = () => dialog.close();
  find('#fl-reset').onclick = () => load(preset('Mixed costs'));
  find('#fl-edit').onclick = () => {
    load(settings);
    dialog.showModal();
  };
  form.onsubmit = event => {
    event.preventDefault();
    const queues = names.slice(0, Number(fieldsByName.size.value)).map((_, i) =>
      Object.fromEntries(Object.keys(fields).map(key => [key, fieldsByName[i + '-' + key].valueAsNumber])));
    dialog.close();
    run({ workers: fieldsByName.workers.valueAsNumber, queues });
  };
  choices[0].click();
}
