import { tenants } from '../../src/scenario.js';
import { diagram } from './processor.js';

const repo = 'https://github.com/KrishnaBECOE07/Fairslot';
const github = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 .8a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2.14c-3.21.7-3.89-1.36-3.89-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.56-.29-5.25-1.28-5.25-5.69 0-1.26.45-2.29 1.19-3.1-.12-.3-.52-1.47.11-3.06 0 0 .97-.31 3.17 1.18a10.99 10.99 0 0 1 5.77 0c2.2-1.49 3.16-1.18 3.16-1.18.64 1.59.24 2.76.12 3.06.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.4-5.27 5.69.42.36.78 1.06.78 2.14v3.14c0 .31.21.67.79.56A11.5 11.5 0 0 0 12 .8Z"/></svg>';
const tenantLabel = ({ id, name }) => `<span class="tenant ${id}"><i></i>${name}</span>`;
const legend = `<div class="legend">${tenants.map(tenantLabel).join('')}</div>`;
const tracks = `<div class="tracks">${['FIFO','FairSlot'].map((name,i) =>
  `<div><b>${name}</b><div class="strip" id="track-${i}"></div></div>`).join('')}</div>${legend}`;

const icons = {
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  compare: 'M3 6h17m-4-4 4 4-4 4M21 18H4m4 4-4-4 4-4',
  jobs: 'M3 6.5 12 2l9 4.5L12 11 3 6.5ZM3 11.5l9 4.5 9-4.5M3 16.5l9 4.5 9-4.5',
  scale: 'M12 3v17m-5 1h10M3 7l18-2M5 7l-3 7a4 4 0 0 0 6 0L5 7Zm14-2-3 7a4 4 0 0 0 6 0l-3-7Z',
  recover: 'M3 12a9 9 0 1 0 2.6-6.4L3 8m0-5v5h5m4-1v5l3 2',
  outside: 'M5 19 19 5M6 5h13v13',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;

function home() {
  return `<section class="hero">
    <div class="pitch">
      <p class="eyebrow">Multi-tenant job scheduler</p>
      <h1>Fair queues for<br><em>shared workers.</em></h1>
      <p class="intro">Keep small queues moving even when one tenant submits 100,000 jobs. FairSlot balances work by tenant weight and job cost.</p>
      <div class="actions">
        <a class="button primary" href="demo/">Try the sandbox ${icon('arrow')}</a>
        <a class="button" href="lab/">${icon('compare')} Compare with FIFO</a>
      </div>
    </div>
    ${diagram()}
  </section>
  <section class="evidence" aria-label="Local PostgreSQL benchmarks">
    <div class="numbers">
      <div><span>${icon('jobs')}</span><div><strong>10,560</strong>Jobs completed in 21 runs</div></div>
      <div><span>${icon('scale')}</span><div><strong>≤ 0.65 <small>pp</small></strong>Mixed-cost service share error</div></div>
      <div><span>${icon('recover')}</span><div><strong>3.79–4.13 <small>s</small></strong>Job reclaim time after a crash</div></div>
    </div>
    <div class="benchmark"><span>PostgreSQL benchmarks · Single host</span><a class="textlink" href="${repo}#live-postgresql-benchmark">View methodology ${icon('outside')}</a></div>
  </section>
  <section class="comparison">
    <div class="split"><div><p class="eyebrow">Queue simulation</p><h2>Who gets the first 24 slots?</h2></div>
    <a class="textlink" href="lab/#costs">Explore adaptive costs ${icon('arrow')}</a></div>
    <div class="panel">
      <div class="scenario"><p>Northstar submits first. Three smaller tenants add 1,000 jobs.</p>
        <div class="actions">
        <label>Northstar jobs <select id="bulk"><option value="1000">1,000</option><option value="10000">10,000</option><option value="100000" selected>100,000</option></select></label>
        <label>Weight <select id="weight"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
        </div>
      </div>
      ${tracks}
      <div class="result">${icon('pulse')}<p id="summary" role="status"></p></div>
    </div>
  </section>
  <section class="next"><div><h2>What happens when a worker fails?</h2><p>Replay a recorded Docker run from the first job to recovery.</p></div>
    <a class="button" href="performance/">Replay the workload ${icon('arrow')}</a>
  </section>`;
}

const heading = (label, title, intro) => `<div class="heading"><p class="eyebrow">${label}</p><h1>${title}</h1><p>${intro}</p></div>`;

function lab() {
  return `${heading('Browser simulation', 'Fairness Lab', 'Compare four scheduling policies or see how learning from job runtimes changes each tenant’s share of worker time.')}
    <div id="fairness-lab"></div>`;
}

function demo() {
  return `${heading('Browser simulation', 'Job sandbox', 'Run 115 jobs across four tenants. Take a worker offline and follow its job through lease expiry and recovery. Reload to start over.')}
  <div class="panel control">
    <div class="actions"><button id="play" class="primary">▶ Run workload</button><button id="step">Step</button><button id="crash">Simulate crash</button><button id="clear">Reset</button></div>
    <label>Workers <select id="slots">${[2,3,4,5,6].map(n=>`<option${n===4?' selected':''}>${n}</option>`).join('')}</select></label>
    <label>Speed <select id="speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
  </div>
  <p class="small" role="status" id="feedback"></p>
  <ol id="recovery-steps" aria-label="Simulated worker recovery" hidden>
    <li>Worker offline</li><li>Lease expired</li><li>Job reclaimed</li><li>Retry succeeded</li>
  </ol>
  <div class="metrics panel">${['Queued','Leased','Completed','Virtual time'].map((n,i)=>`<div>${n}<strong id="stat${i}"></strong></div>`).join('')}</div>
  <div class="pair"><section class="panel"><h2>Tenant queues</h2><div id="queues"></div></section>
    <section class="panel"><h2>Worker pool</h2><div id="workers"></div></section></div>
  <div class="pair"><section class="panel"><h2>Dispatch history</h2><p class="small">Select a dispatch to inspect its job.</p><div id="history"></div></section>
    <section class="panel"><h2 id="inspect">Job inspection</h2><ol id="events"></ol></section></div>
  <p class="small">Each step advances 250 ms. Jobs have unit cost, equal tenant weights and a duration of 0.5–1 second. A crash models 1.5 seconds of remaining lease time plus 500 ms of retry delay.</p>`;
}

function docs() {
  return `${heading('System design', 'How it works', 'FairSlot is a Node.js background job engine. Producers submit work over HTTP. Independent workers claim jobs from a coordinator backed by a durable ledger.')}
    <div class="guide"><aside aria-label="On this page"><b>On this page</b><a href="#capacity">Share capacity</a><a href="#recovery">Recover lost work</a><a href="#replicas">Coordinate replicas</a><a href="#engine">Run the engine</a></aside><div>
      <section id="capacity"><h2><span>01</span> Share capacity</h2><p>A tenant is eligible when it has a ready job and room under its concurrency cap. The scheduler picks the tenant with the least effective service. Ties favor the tenant that waited longest since its last dispatch.</p><p>Each claim adds estimated cost divided by weight to the tenant’s service. A job costing 6 adds 3 units at weight 2. A global floor prevents idle tenants accumulating unlimited credit. Within a tenant, aging lets old jobs move ahead of higher priorities.</p><a class="textlink" href="../lab/">Experiment with weights →</a></section>
      <section id="recovery"><h2><span>02</span> Recover lost work</h2><p>A worker holds a renewable lease. If it disappears, its lease expires and the job becomes eligible for a bounded retry. The coordinator rejects late writes from the old lease. Exhausted jobs go to the dead-letter queue for audited replay.</p><p>Delivery is at least once. A handler can run twice after a crash, so external effects need their own deduplication using a stable job ID.</p><a class="textlink" href="../demo/">Simulate a worker crash →</a></section>
      <section id="replicas"><h2><span>03</span> Coordinate replicas</h2><p>PostgreSQL supplies a shared clock and locks the scheduler row during writes. Coordinators agree on dispatch order, leases and capacity. This trades throughput for consistency under contention.</p><p>In the local mixed-cost benchmark, median throughput was 102.13 jobs/s with one coordinator and 89.69 with two. The second coordinator provided failover.</p><a class="textlink" href="${repo}/blob/main/docs/postgres-benchmark-2026-12-06.jsonl">Inspect raw results ↗</a></section>
      <section id="engine"><h2><span>04</span> Run the engine</h2><p>The public sandbox uses the engine’s tenant selection code and models workers in your browser. To try real processes, clone the project with Node.js 22.20+ installed and run the SQLite demo.</p>
      <pre>git clone ${repo}.git
cd Fairslot
npm run demo</pre><p>Open <code>http://127.0.0.1:4317/console</code> and select <b>Run live workload</b>.</p><a class="textlink" href="${repo}#submit-a-job">Explore the HTTP API ↗</a></section>
    </div></div>`;
}

function performance() {
  return `${heading('Recorded metrics · PostgreSQL', 'Performance replay', 'Follow 115 jobs and a recovery drill across three workers. Select a point on any chart or play the recording at double speed.')}
  <div class="perf-controls">
    <button id="replay-play" class="primary">▶ Play run</button><button id="replay-drill">Jump to drill</button>
    <input type="range" id="replay-seek" aria-label="Recorded metrics snapshot" min="0" step="1">
    <span id="replay-time"></span>
  </div>
  <p id="replay-phase" role="status"></p><div id="recorded-charts"></div>
  <a class="textlink" href="${repo}#live-metrics">Run the live console and Grafana ↗</a>`;
}

const pages = { home, demo, lab, performance, docs };
export const routes = { home: '', demo: 'Sandbox', lab: 'Fairness Lab', performance: 'Metrics', docs: 'How it works' };
const descriptions = {
  home: 'Explore weighted job scheduling, compare FIFO queue waits and simulate worker recovery in your browser.',
  demo: 'Run 115 jobs across four tenants, simulate a worker crash and follow the retry through recovery.',
  lab: 'Compare four schedulers using your own tenant weights, job costs and worker counts.',
  performance: 'Explore throughput, queue depth and recovery in a recorded PostgreSQL run with three workers.',
  docs: 'Learn how FairSlot allocates worker capacity, recovers expired leases and coordinates replicas.',
};

export function renderPage(page, prefix, local = false) {
  const title = 'FairSlot · ' + (routes[page] || 'Multi-tenant job scheduler');
  const site = 'https://krishnabecoe07.github.io/Fairslot/';
  const brand = `<a class="brand" href="${prefix}"><img src="${prefix}web/public/mark.svg" width="30" height="30" alt="">FairSlot</a>`;
  return `<!doctype html>
<html lang="en"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="theme-color" content="#090a11">
  <meta name="description" content="${descriptions[page]}">
  ${local ? '' : `<meta property="og:type" content="website">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${descriptions[page]}">
  <meta property="og:url" content="${site}${page === 'home' ? '' : page + '/'}">
  <meta property="og:image" content="${site}web/public/preview.jpg">
  <meta property="og:image:width" content="1568">
  <meta property="og:image:height" content="822">
  <meta property="og:image:alt" content="FairSlot scheduler diagram and local PostgreSQL benchmark results">
  <meta name="twitter:card" content="summary_large_image">`}
  <link rel="icon" href="${prefix}web/public/mark.svg">
  <link rel="preload" as="font" type="font/woff2" href="${prefix}web/public/geist.woff2" crossorigin>
  <link rel="stylesheet" href="${prefix}web/public/ui.css">
  <link rel="stylesheet" href="${prefix}web/public/theme.css">
  ${page === 'lab' ? `<link rel="stylesheet" href="${prefix}web/public/lab.css">` : ''}
  ${page === 'performance' ? `<link rel="stylesheet" href="${prefix}web/public/charts.css">` : ''}
  <script type="module" src="${prefix}web/public/${page === 'performance' ? 'replay' : 'main'}.js"></script>
</head>
<body data-page="${page}"><header><div class="frame">
  ${brand}<nav aria-label="Main"><a class="home-link" href="${prefix}"${page==='home'?' aria-current="page"':''}>Overview</a>${Object.entries(routes).filter(([id])=>id!=='home').map(([id,label])=>
    `<a href="${prefix}${id}/"${page===id?' aria-current="page"':''}>${label}</a>`).join('')}</nav>
  <a class="github button" href="${repo}">${github} GitHub ${icon('outside')}</a>
</div></header>
<main class="frame">${pages[page]()}</main>
<footer class="frame">${brand}<span>Built by <a href="https://github.com/KrishnaBECOE07">Krishna Pandey</a></span>
  ${local?'<a href="/console">Operator console</a>':''}<a href="${repo}#testing-and-verification">Tests &amp; benchmarks ↗</a>
</footer></body></html>`;
}
