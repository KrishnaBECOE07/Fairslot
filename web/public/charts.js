// Use the change in each histogram bin, never a lifetime percentile.
export function quantile(bins, previous, bounds, fraction) {
  if (!bins || !previous) return null;
  const delta = bins.map((count, i) => count - previous[i]);
  if (delta.some(n => n < 0)) return null;
  const total = delta.reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  let rank = Math.ceil(total * fraction);
  for (const [i, count] of delta.entries()) {
    rank -= count;
    if (rank <= 0) return bounds[i] ?? Infinity;
  }
  return null;
}

const counters = ['succeeded', 'retries', 'dead_lettered', 'lease_expirations', 'lease_reclaims'];

export function measurement(samples, i, { waitBounds, lockBounds }) {
  const now = samples[i];
  const continuous = n => n > 0 && samples[n].source === samples[n-1].source &&
    samples[n].at > samples[n-1].at && samples[n].at - samples[n-1].at < 3500 &&
    counters.every(key => samples[n][key] >= samples[n-1][key]);
  let start = i;
  while (continuous(start) && now.at - samples[start].at < 5000) start--;
  const base = samples[start];
  const seconds = (now.at - base.at) / 1000;
  const result = { at: now.at, gap: start === i, queued: now.queued, running: now.running,
    utilization: now.capacity ? 100 * now.busy / now.capacity : null };
  for (const key of counters) result[key] = seconds ? (now[key] - base[key]) / seconds : null;
  for (const p of [50, 95, 99]) {
    result['wait' + p] = quantile(now.wait, base.wait, waitBounds, p / 100);
    result['lock' + p] = quantile(now.lock, base.lock, lockBounds, p / 100);
  }
  return result;
}

export function serviceShares(first, last) {
  const items = Object.entries(last.service).map(([id, cost]) =>
    ({ id, cost: Math.max(0, cost - (Object.hasOwn(first.service, id) ? first.service[id] : 0)) }));
  const total = items.reduce((sum, t) => sum + t.cost, 0);
  return items.map(t => ({ ...t, percent: total ? 100 * t.cost / total : null }))
    .sort((a,b) => b.cost - a.cost || a.id.localeCompare(b.id));
}

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const fmt = value => number.format(value);
const ms = value => value >= 1000 ? fmt(value / 1000) + ' s' : fmt(value) + ' ms';
const rate = n => fmt(n) + '/s';
const colors = ['#5cdac1', '#80baff', '#ffb376', '#b09aff', '#ff969d'];
const graphs = [
  ['Job throughput', 'Successful completions per second', rate, [['succeeded', 'Succeeded', 0]]],
  ['Queue depth', 'Queued includes delayed jobs', fmt, [['queued', 'Queued', 1], ['running', 'Running', 0]]],
  ['Queue wait', 'Eligibility to claim · histogram upper bounds', ms, [['wait50','p50',0], ['wait95','p95',1], ['wait99','p99',2]]],
  ['Worker utilization', 'Leased slots on recently active workers', n => fmt(n) + '%', [['utilization','Busy',3]]],
  ['Retries and failures', 'Rescheduled attempts and terminal failures per second', rate, [['retries','Retries',2], ['dead_lettered','Dead letters',4]]],
  ['Lease recovery', 'Expired leases and subsequent claims per second', rate, [['lease_expirations','Expired',4], ['lease_reclaims','Reclaimed',0]]],
  ['Scheduler lock wait', 'PostgreSQL lock round trip · histogram upper bounds', ms, [['lock50','p50',0], ['lock95','p95',1], ['lock99','p99',2]]],
];

const empty = '—';
const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
export const elapsed = at => '+' + (at / 1000).toFixed(1) + 's';

function plot(card, points, index, graph, limits, clock) {
  const [, , format, lines] = graph;
  const current = points[index];
  const first = points[0].at;
  const span = points.at(-1).at - first;
  const x = at => span ? 1000 * (at - first) / span : 0;
  const text = n => n == null ? empty : n === Infinity ? '> ' + ms(limits.at(-1)) : format(n);
  let peak = lines[0][0] === 'utilization' ? 100 : 0;
  let observed = false;
  for (const point of points) for (const [key] of lines) {
    if (point[key] != null) {
      peak = Math.max(peak, point[key] === Infinity ? limits.at(-1) : point[key]);
      observed = true;
    }
  }
  const svg = card.querySelector('svg');
  const hint = card.querySelector('.perf-empty');
  const lock = lines[0][0] === 'lock50';
  hint.textContent = observed ? '' : lock && !limits ? 'Available with PostgreSQL' :
    lines[0][0] === 'utilization' ? 'No workers reporting' :
    points.length === 1 ? 'Collecting samples…' : 'No observations in this window';
  card.querySelector('.perf-top').textContent = peak && observed ? 'Scale 0 – ' + text(peak) : '';
  card.querySelector('.perf-start').textContent = clock(first);
  card.querySelector('.perf-end').textContent = span ? clock(first + span) : '';
  const paths = [];
  lines.forEach(([key, , color], n) => {
    card.querySelectorAll('strong')[n].textContent = text(current[key]);
    let path = '', area = '', connected = false, lastX;
    const closeArea = () => {
      if (connected) area += 'L' + lastX + ' 100Z';
      connected = false;
    };
    for (const p of points) {
      const v = p[key];
      if (v == null || p.gap) closeArea();
      if (v == null) continue;
      const y = 100 - 96 * (v === Infinity ? limits.at(-1) : v) / (peak || 1);
      // A small horizontal stroke keeps isolated observations visible.
      lastX = x(p.at).toFixed(1);
      const point = lastX + ' ' + y.toFixed(1);
      path += (connected ? 'L' : 'M') + point + 'h0.1';
      if (lines.length === 1) area += (connected ? 'L' : 'M' + lastX + ' 100L') + point;
      connected = true;
    }
    if (lines.length === 1) {
      closeArea();
      const id = 'shade-' + key;
      paths.push(`<defs><linearGradient id="${id}" x2="0" y2="1">
        <stop stop-color="${colors[color]}" stop-opacity=".28"/>
        <stop offset="1" stop-color="${colors[color]}" stop-opacity=".02"/>
        </linearGradient></defs><path class="area" fill="url(#${id})" d="${area}"/>`);
    }
    // A dashed overlay leaves both colors visible when two series coincide.
    const dash = n === 1 ? '9 5' : n === 2 ? '2 6' : 'none';
    paths.push(`<path stroke="${colors[color]}" stroke-dasharray="${dash}" d="${path}"/>`);
  });
  const marker = x(current.at);
  svg.innerHTML = paths.join('') + `<path stroke="#ffffff55" stroke-dasharray="3 3" d="M${marker} 0V100"/>`;
}

function distribution(node, first, selected) {
  const rows = serviceShares(first, selected);
  const visible = rows.slice(0, 6);
  if (rows.length > 6) {
    const rest = rows.slice(6);
    visible.push({ id: 'Other (' + rest.length + ')', percent: rows[0].percent == null ? null :
      rest.reduce((n, t) => n + t.percent, 0) });
  }
  node.replaceChildren(...visible.map(({ id, percent }, i) => {
    const row = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = label.title = id;
    const track = document.createElement('progress');
    track.max = 100;
    track.value = percent ?? 0;
    track.setAttribute('aria-label', id + ' share');
    track.style.setProperty('--tenant', colors[i % colors.length]);
    const value = document.createElement('b');
    value.textContent = percent == null ? empty : fmt(percent) + '%';
    row.append(label, track, value);
    return row;
  }));
}

export function mountCharts(root, slider, replay = false) {
  const clock = replay ? elapsed : at => time.format(at);
  root.classList.add('perf');
  root.innerHTML = `<div class="perf-summary">${['Succeeded','Retries','Dead letters','Leased slots'].map(title =>
    `<div>${title}<strong>—</strong></div>`).join('')}</div>
    <div class="perf-grid">${graphs.map(([title, note, , lines]) => `<article>
      <h2>${title}</h2><p>${note}</p>
      <div class="perf-values">${lines.map(([, label]) => `<span>${label} <strong>—</strong></span>`).join('')}</div>
      <div class="perf-plot"><span class="perf-empty"></span>
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"></svg>
      </div><div class="perf-axis"><span class="perf-start"></span><span class="perf-top"></span><span class="perf-end"></span></div>
    </article>`).join('')}
    <article><h2>Tenant service share</h2><p>Estimated cost dispatched since the start of this window</p><div class="perf-share"></div></article></div>
    <p class="perf-foot">Counters show totals at the selected time. Rates and percentiles use about five seconds of recent activity. A dash means no observation. Duration charts show histogram bucket limits.</p>`;
  // Use the same accessible slider for keyboard, touch and plot selections.
  let visible = [];
  for (const chart of root.querySelectorAll('.perf-plot')) {
    chart.title = 'Select a time to inspect all charts';
    chart.onclick = (event) => {
      if (slider.disabled || !visible.length) return;
      const { left, width } = chart.getBoundingClientRect();
      const offset = (event.clientX - left) / width;
      const target = visible[0].at + offset * (visible.at(-1).at - visible[0].at);
      const nearest = visible.reduce((best, sample, i) =>
        Math.abs(sample.at - target) < Math.abs(visible[best].at - target) ? i : best, 0);
      slider.value = Number(slider.min) + nearest;
      slider.dispatchEvent(new Event('input'));
    };
  }
  const cards = root.querySelectorAll('article');
  const totals = root.querySelectorAll('.perf-summary strong');
  graphs.forEach(([, , , lines], i) => lines.forEach(([, , color], j) => {
    cards[i].querySelectorAll('strong')[j].style.color = colors[color];
  }));
  return (samples, points, index, bounds) => {
    visible = samples;
    const s = samples[index];
    cards[5].querySelector('p').textContent = `Total expirations ${fmt(s.lease_expirations)} · Reclaims ${fmt(s.lease_reclaims)} · Rates below`;
    [fmt(s.succeeded), fmt(s.retries), fmt(s.dead_lettered), s.busy + ' / ' + s.capacity]
      .forEach((value, i) => { totals[i].textContent = value; });
    graphs.forEach((graph, i) => plot(cards[i], points, index, graph,
      graph[3][0][0] === 'lock50' ? s.lock && bounds.lockBounds : bounds.waitBounds, clock));
    distribution(root.querySelector('.perf-share'), samples[0], s);
  };
}
