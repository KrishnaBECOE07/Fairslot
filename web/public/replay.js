import { elapsed, measurement, mountCharts } from './charts.js';
import { recording, samples } from './recording.js';

const play = document.getElementById('replay-play');
const scrub = document.getElementById('replay-seek');
const plot = mountCharts(document.getElementById('recorded-charts'), scrub, true);
const phase = document.getElementById('replay-phase');
const points = samples.map((_, i) => measurement(samples, i, recording));
const last = samples.length - 1;
scrub.max = last;
let timer;

function show(i) {
  const s = samples[i];
  scrub.value = i;
  scrub.setAttribute('aria-valuetext', elapsed(s.at));
  document.getElementById('replay-time').textContent = elapsed(s.at) + ' / ' + elapsed(samples[last].at);
  phase.textContent = s.succeeded === 114 ? 'Recovered · The replacement finished the test job.' :
    s.lease_reclaims ? 'Reclaimed · A regular worker picked up the test job.' :
    s.lease_expirations ? 'Lease expired · The job is waiting to retry.' :
    s.at > recording.drillAt ? 'Drill · A disposable worker stops renewing its lease.' :
    s.succeeded === 113 ? 'Queue drained · 113 successes and two intentional dead letters.' :
    s.queued || s.running ? 'Workload · Three workers process 115 jobs across four tenants.' :
    'Ready · The coordinator is waiting for work.';
  plot(samples, points, i, recording);
}

function pause() {
  clearTimeout(timer);
  timer = null;
  play.textContent = '▶ Play run';
}

function advance(i) {
  show(i);
  if (i === last) return pause();
  play.textContent = 'Ⅱ Pause';
  timer = setTimeout(() => advance(i + 1), (samples[i+1].at - samples[i].at) / 2);
}

play.onclick = () => {
  if (timer) return pause();
  const i = Number(scrub.value);
  advance(i === last ? 0 : i);
};
scrub.oninput = () => { pause(); show(Number(scrub.value)); };
document.getElementById('replay-drill').onclick = () => {
  pause();
  advance(samples.findIndex(s => s.at === recording.drillAt));
};
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
show(last);
