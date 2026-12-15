import { compareCosts, scenarios } from '../../src/cost-study.js';

const labels = { static: 'Declared', observe: 'Observe', adaptive: 'Adaptive' };
const fmt = (n) => n.toFixed(2);

function renderBar({ mode, tenants, deviation_pp }) {
  const [a, b] = tenants;
  return `<div class="cost-line">
    <b>${labels[mode]}</b>
    <div>
      <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
        <rect width="100" height="10" fill="var(--mint)"/>
        <rect width="${a.share_pct}" height="10" fill="var(--accent)"/>
        <path d="M50 0V10" stroke="#0d0c19" stroke-width="2" stroke-dasharray="4 2" vector-effect="non-scaling-stroke"/>
      </svg>
      <div class="cost-shares">
        <span>Northstar · ${fmt(a.share_pct)}%</span>
        <span>Lumen · ${fmt(b.share_pct)}%</span>
      </div>
    </div>
    <strong>${fmt(deviation_pp)} pp</strong>
  </div>`;
}

function mountExperiment(root) {
  root.innerHTML = `<div class="fl-bar">
    <h2>Who gets the worker time?</h2>
    <label>Scenario <select id="cost-scenario">${Object.entries(scenarios)
      .map(([id, s]) => `<option value="${id}">${s.title}</option>`)
      .join('')}</select></label>
  </div>
  <p id="cost-context"></p>
  <div class="cost-slider">
    <label for="cost-count">Dispatches</label>
    <input id="cost-count" type="range" min="1" max="1000" value="1000">
    <output for="cost-count" id="cost-position"></output>
  </div>
  <div class="fl-bar cost-legend"><span>Worker time · 50% target each</span><span>Gap from target</span></div>
  <div id="cost-bars"></div>
  <p class="fl-note" id="cost-insight" role="status"></p>
  <div class="cost-model"></div>
  <details><summary>How the estimate works</summary>
    <p>This simulation keeps one worker busy with two equally weighted queues. The bars measure the total time each tenant actually occupied the worker over the selected dispatches. The gap is the absolute difference from 50%, in percentage points.</p>
    <p>Declared always uses the submitted cost. Observe learns durations while charging the submitted cost. Adaptive starts with the declared cost and switches after three successful measurements per tenant and handler. The first sample sets the estimate. Each later sample contributes 20% and the previous estimate contributes 80%. Every 100 ms counts as one unit, rounded to the nearest integer and limited to 1–1,000.</p>
    <p>Drag back to the first few jobs to see the effect of learning. The virtual clock excludes database and network time. <a href="https://github.com/KrishnaBECOE07/Fairslot/blob/main/docs/ADAPTIVE-COSTS.md">See the live PostgreSQL trials ↗</a></p>
  </details>`;
  const find = (selector) => root.querySelector(selector);
  const scenario = find('#cost-scenario');
  const slider = find('#cost-count');
  function draw() {
    const n = Number(slider.value);
    const { duration, declared, changeAt } = scenarios[scenario.value];
    find('#cost-position').textContent = n.toLocaleString('en-US');
    find('#cost-context').textContent =
      `Northstar jobs take ${duration[0]} ms and declare cost ${declared[0]}. Lumen jobs take ${duration[1]} ms and declare cost ${declared[1]}.` +
      (changeAt ? ' Their runtimes swap at dispatch 501.' : '');
    const { results } = compareCosts(scenario.value, n);
    const [baseline, , adaptive] = results;
    find('#cost-bars').innerHTML = results.map(renderBar).join('');
    const diff = baseline.deviation_pp - adaptive.deviation_pp;
    const delta =
      Math.abs(diff) < 0.005
        ? 'Both policies are equally close to the target.'
        : `Adaptive scheduling ${diff > 0 ? 'reduces' : 'increases'} the gap by ${fmt(Math.abs(diff))} percentage points.`;
    const notes = {
      short: 'Both runtimes round to one unit. The declared costs preserve the 5 to 1 ratio.',
      accurate: 'The declared costs already match the runtime ratio.',
      understated: 'Equal charges give longer jobs a disproportionate share of worker time.',
      shift: 'The estimate needs fresh completions to catch up after the swap.',
    };
    find('#cost-insight').textContent = delta + ' ' + notes[scenario.value];
    find('.cost-model').innerHTML = adaptive.tenants
      .map(
        ({ jobs, next }, i) =>
          `<div><b>${i ? 'Lumen' : 'Northstar'}</b> · ${jobs} jobs
      <p>Declared <b>${next.declared_cost}</b> · Estimate <b>${next.estimated_cost ?? '—'}</b> · Next charge <b>${next.cost}</b></p></div>`,
      )
      .join('');
  }
  scenario.onchange = slider.oninput = draw;
  draw();
}

export function mountLabViews(container) {
  container.classList.add('fl');
  container.innerHTML = `<div class="lab-views" role="group" aria-label="Experiment">
    <button type="button">Scheduling policies</button><button type="button">Adaptive costs</button>
  </div><div id="policies"></div><section class="fl-panel" id="cost-experiment" hidden></section>`;
  const policies = container.querySelector('#policies');
  const experiment = container.querySelector('#cost-experiment');
  const [first, second] = container.querySelectorAll('.lab-views button');
  const choose = (adaptive) => {
    first.setAttribute('aria-pressed', String(!adaptive));
    second.setAttribute('aria-pressed', String(adaptive));
    experiment.hidden = !adaptive;
    policies.hidden = adaptive;
    if (adaptive && !experiment.childElementCount) mountExperiment(experiment);
  };
  const isPublic = document.body.dataset.page === 'lab';
  function select(adaptive) {
    if (isPublic) history.replaceState(null, '', adaptive ? '#costs' : location.pathname + location.search);
    choose(adaptive);
  }
  first.onclick = () => select(false);
  second.onclick = () => select(true);
  choose(isPublic && location.hash === '#costs');
  if (isPublic) window.addEventListener('hashchange', () => choose(location.hash === '#costs'));
  return policies;
}
