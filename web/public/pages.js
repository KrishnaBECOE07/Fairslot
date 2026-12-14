import { tenants } from '../../src/scenario.js';

const repo = 'https://github.com/KrishnaBECOE07/Fairslot';
const github = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 .8a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2.14c-3.21.7-3.89-1.36-3.89-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.56-.29-5.25-1.28-5.25-5.69 0-1.26.45-2.29 1.19-3.1-.12-.3-.52-1.47.11-3.06 0 0 .97-.31 3.17 1.18a10.99 10.99 0 0 1 5.77 0c2.2-1.49 3.16-1.18 3.16-1.18.64 1.59.24 2.76.12 3.06.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.4-5.27 5.69.42.36.78 1.06.78 2.14v3.14c0 .31.21.67.79.56A11.5 11.5 0 0 0 12 .8Z"/></svg>';
const tenantLabel = ({ id, name }) => `<span class="tenant ${id}"><i></i>${name}</span>`;
const legend = `<div class="legend">${tenants.map(tenantLabel).join('')}</div>`;
const tracks = `<div class="tracks">${['FIFO','FairSlot'].map((name,i) =>
  `<div><b>${name}</b><div class="strip" id="track-${i}"></div></div>`).join('')}</div>${legend}`;

function diagram() {
  return `<figure class="diagram">
  <svg viewBox="0 0 550 312" role="img" aria-label="Four tenant queues route through FairSlot to three shared workers">
    <defs>
      <pattern id="dots" width="17" height="17" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".86" fill="#475052"/></pattern>
      <linearGradient id="metal" x2="0" y2="1"><stop stop-color="#323939"/><stop offset="1" stop-color="#161c1f"/></linearGradient>
      <linearGradient id="chip" x2=".75" y2="1"><stop stop-color="#ffe0a2"/><stop offset="1" stop-color="#ffac44"/></linearGradient>
    </defs>
    <rect width="550" height="312" fill="url(#dots)" opacity=".52"/>
    <g class="caption"><text x="21" y="32">TENANT QUEUES</text><text x="427" y="32">WORKER POOL</text></g>
    ${tenants.map(({ id, name }, i) => {
      const y = 78 + i * 54;
      return `<g class="${id}">
        <text x="21" y="${y - 14}" fill="currentColor" font-size="13" font-weight="600">${name}</text>
        ${Array.from({length: [8, 4, 6, 3][i]}, (_, n) =>
          `<rect x="${21 + n * 17}" y="${y - 5}" width="12" height="17" rx="3" fill="currentColor" opacity="${1 - n * .079}"/>`).join('')}
        <path id="in${i}" class="wire" d="M${[163,95,129,78][i]} ${y+4} H173 C211 ${y+4} 213 ${132+i*20} 255 ${132+i*20}"/>
        <circle r="4" fill="currentColor" class="pulse"><animateMotion dur="3.6s" begin="-${i*.9}s" repeatCount="indefinite"><mpath href="#in${i}"/></animateMotion></circle>
      </g>`;
    }).join('')}
    ${[88,162,236].map((y,i) => `<g class="${['lumen','northstar','terrace'][i]}">
      <path id="out${i}" class="wire" d="M332 ${138+i*24} C385 ${138+i*24} 379 ${y} 421 ${y} H436"/>
      <circle r="4" class="pulse" fill="currentColor"><animateMotion dur="2.7s" begin="-${i*.9}s" repeatCount="indefinite"><mpath href="#out${i}"/></animateMotion></circle>
      <rect x="425" y="${y-22}" width="104" height="44" rx="9" fill="url(#metal)" stroke="#535c5e"/>
      <text x="438" y="${y+5}" fill="#e4e8e6" font-size="13" class="mono">wrk-0${i+1}</text>
      <circle cx="512" cy="${y}" r="3.5" fill="currentColor" class="pulse"/>
    </g>`).join('')}
    <g transform="translate(294 162)">
      ${[0,90,180,270].map(angle => `<g transform="rotate(${angle})">${Array.from({length:7},(_,i)=>`<rect x="${i*11-35}" y="-55" width="5" height="13" rx="2" fill="#be9660"/>`).join('')}</g>`).join('')}
      <rect x="-47" y="-47" width="94" height="94" rx="16" fill="url(#metal)" stroke="#f4b965"/>
      <rect class="core" x="-36" y="-36" width="72" height="72" rx="12" fill="url(#chip)" stroke="#ffdfa2"/>
      <path stroke="#26231d" stroke-width="8" stroke-linecap="round" d="M-15 16V4 M0 16V-7 M15 16V-17"/>
      <text text-anchor="middle" y="83" fill="#ffcc80" font-size="15" font-weight="650">FairSlot</text>
    </g>
  </svg>
  <button class="motion" aria-label="Pause diagram" type="button">Ⅱ</button></figure>`;
}

function home() {
  return `<section class="hero">
    <div><p class="eyebrow">Multi-tenant job scheduler</p>
      <h1>Fair queues for<br><em>shared workers.</em></h1>
      <p class="intro">When one tenant submits 100,000 jobs, everyone else still gets a turn. FairSlot assigns work using estimated job costs and tenant weights.</p>
      <div class="actions"><a class="button primary" href="demo/">Try the sandbox <span>→</span></a><a class="button" href="lab/">Compare with FIFO</a></div>
    </div>
    ${diagram()}
  </section>
  <section class="comparison">
    <div class="split"><div><p class="eyebrow">Queue simulation</p><h2>Who gets the first 24 slots?</h2></div>
    <a class="textlink" href="lab/">Open Fairness Lab ↗</a></div>
    <p>Northstar queues 100,000 jobs first. Three smaller tenants add 1,000 more.</p>
    <div class="panel">${tracks}</div>
    <p class="result" id="summary"></p>
  </section>
  <section class="evidence"><h2>Tested on PostgreSQL</h2><p>21 local benchmark runs on one machine with real coordinator and worker processes.</p>
    <div class="numbers"><div><strong>10,560</strong>Jobs completed across all runs</div><div><strong>≤ 0.65 pp</strong>Service share error in mixed-cost runs</div><div><strong>3.79–4.13 s</strong>Time to reclaim the tracked job after a crash</div></div>
    <a class="textlink" href="${repo}#live-postgresql-benchmark">Read the benchmark methodology ↗</a>
  </section>`;
}

const heading = (label, title, intro) => `<div class="heading"><p class="eyebrow">${label}</p><h1>${title}<em>.</em></h1><p>${intro}</p></div>`;

function lab() {
  return `${heading('Browser simulation', 'Fairness Lab', 'Compare first-in, first-out (FIFO) with weighted scheduling on the same jobs. Increase a tenant’s weight to give it a larger share of dispatches.')}
    <form id="settings" class="panel">
      <div class="fields"><label>Northstar jobs<input name="bulk" type="number" min="100" max="200000" value="100000" required></label>
        <label>Worker slots<input name="workers" type="number" min="1" max="64" value="4" required></label>
        ${tenants.map(t => `<label>${tenantLabel(t)} weight<input name="${t.id}" type="number" min="1" max="100" value="1" required></label>`).join('')}
      </div><div class="actions"><button class="primary">Run comparison →</button><button type="reset">Reset</button><small id="changes" role="status"></small></div>
    </form>
    <p class="small">Each job takes 250 ms. All arrive before dispatch, grouped by tenant in the order below. Both policies run without tenant concurrency caps.</p>
    <div class="panel"><h2>First 24 dispatches</h2>${tracks}</div>
    <section class="panel"><h2>Queue wait by tenant</h2><p id="summary" role="status"></p>
      <div class="table"><table><thead><tr><th>Tenant</th><th>Jobs</th><th>FIFO first</th><th>FairSlot first</th><th>FIFO p95</th><th>FairSlot p95</th></tr></thead><tbody id="rows"></tbody></table></div>
      <small>p95 is the time by which 95% of that tenant’s jobs have started. Times use a virtual clock.</small>
    </section>`;
}

function demo() {
  return `${heading('Browser simulation', 'Job sandbox', 'Run 115 jobs across four tenants. Take a worker offline and follow its job through lease expiry and recovery. Everything resets when you reload.')}
  <div class="panel control">
    <div class="actions"><button id="play" class="primary">▶ Run workload</button><button id="step">Step</button><button id="crash">Simulate crash</button><button id="clear">Reset</button></div>
    <label>Workers <select id="slots">${[2,3,4,5,6].map(n=>`<option${n===4?' selected':''}>${n}</option>`).join('')}</select></label>
    <label>Speed <select id="speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
  </div>
  <p class="small" role="status" id="feedback"></p>
  <div class="metrics panel">${['Queued','Leased','Completed','Virtual time'].map((n,i)=>`<div>${n}<strong id="stat${i}"></strong></div>`).join('')}</div>
  <div class="pair"><section class="panel"><h2>Tenant queues</h2><div id="queues"></div></section>
    <section class="panel"><h2>Worker pool</h2><div id="workers"></div></section></div>
  <div class="pair"><section class="panel"><h2>Dispatch history</h2><p class="small">Select a dispatch to inspect its job.</p><div id="history"></div></section>
    <section class="panel"><h2 id="inspect">Job inspection</h2><ol id="events"></ol></section></div>
  <p class="small">Each step advances 250 ms. Jobs have unit cost, equal tenant weights and a duration of 0.5–1 second. A crash models 1.5 seconds of remaining lease time plus 500 ms of retry delay.</p>`;
}

function docs() {
  return `${heading('System design', 'How it works', 'FairSlot is a Node.js background job engine. Producers submit work over HTTP. Independent workers claim jobs from a coordinator backed by a durable ledger.')}
    <div class="guide">
      <section><h2>01 &nbsp; Share capacity</h2><p>A tenant is eligible when it has a ready job and room under its concurrency cap. The scheduler picks the tenant with the least effective service. Ties favor the tenant that waited longest since its last dispatch.</p><p>Each claim adds estimated cost divided by weight to the tenant’s service. A job costing 6 adds 3 units at weight 2. A global floor prevents idle tenants accumulating unlimited credit. Within a tenant, aging lets old jobs move ahead of higher priorities.</p><a class="textlink" href="../lab/">Experiment with weights →</a></section>
      <section><h2>02 &nbsp; Recover lost work</h2><p>A worker holds a renewable lease. If it disappears, its lease expires and the job becomes eligible for a bounded retry. The coordinator rejects late writes from the old lease. Exhausted jobs go to the dead-letter queue for audited replay.</p><p>Delivery is at least once. A handler can run twice after a crash, so external effects need their own deduplication using a stable job ID.</p><a class="textlink" href="../demo/">Simulate a worker crash →</a></section>
      <section><h2>03 &nbsp; Coordinate replicas</h2><p>PostgreSQL supplies a shared clock and locks the scheduler row during writes. Coordinators agree on dispatch order, leases and capacity. This trades throughput for consistency under contention.</p><p>In the local mixed-cost benchmark, median throughput was 102.13 jobs/s with one coordinator and 89.69 with two. The second coordinator provided failover.</p><a class="textlink" href="${repo}/blob/main/docs/postgres-benchmark-2026-12-06.jsonl">Inspect raw results ↗</a></section>
      <section><h2>04 &nbsp; Run the engine</h2><p>The public sandbox uses the engine’s tenant selection code and models workers in your browser. To try real processes, clone the project with Node.js 22.20+ installed and run the SQLite demo.</p>
      <pre>git clone ${repo}.git
cd Fairslot
npm run demo</pre><p>Open <code>http://127.0.0.1:4317/console</code> and select <b>Run live workload</b>.</p><a class="textlink" href="${repo}#submit-a-job">Explore the HTTP API ↗</a></section>
    </div>`;
}

const pages = { home, demo, lab, docs };
export const routes = { home: '', demo: 'Sandbox', lab: 'Fairness Lab', docs: 'How it works' };

export function renderPage(page, prefix, local = false) {
  const brand = `<a class="brand" href="${prefix}"><img src="${prefix}web/public/mark.svg" width="30" height="30" alt="">FairSlot</a>`;
  return `<!doctype html>
<html lang="en"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>FairSlot · ${routes[page] || 'Multi-tenant job scheduler'}</title>
  <meta name="description" content="Explore weighted job scheduling, compare FIFO queue waits and simulate worker recovery in your browser.">
  <link rel="icon" href="${prefix}web/public/mark.svg">
  <link rel="stylesheet" href="${prefix}web/public/theme.css">
  <script type="module" src="${prefix}web/public/main.js"></script>
</head>
<body data-page="${page}"><header><div class="frame">
  ${brand}<nav aria-label="Main">${Object.entries(routes).filter(([id])=>id!=='home').map(([id,label])=>
    `<a href="${prefix}${id}/"${page===id?' aria-current="page"':''}>${label}</a>`).join('')}</nav>
  <a class="github" href="${repo}">${github} GitHub ↗</a>
</div></header>
<main class="frame">${pages[page]()}</main>
<footer class="frame">${brand}<span>Built by <a href="https://github.com/KrishnaBECOE07">Krishna Pandey</a></span>
  ${local?'<a href="/console">Operator console</a>':''}<a href="${repo}#testing-and-verification">Tests &amp; benchmarks ↗</a>
</footer></body></html>`;
}
