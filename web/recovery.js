const byId = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hour12: false,
});
const states = { running: 'Running', queued: 'Queued', succeeded: 'Succeeded', cancelled: 'Cancelled', dead_letter: 'Dead letter' };
const titles = { submitted: 'Submitted', retry_scheduled: 'Retry scheduled', succeeded: 'Completed',
  cancellation_requested: 'Cancellation requested', cancelled: 'Cancelled', dead_lettered: 'Dead letter', replayed: 'Replay created' };
const terminal = job => !['running', 'queued'].includes(job.status);
const elapsed = ms => (Math.max(0, ms) / 1000).toFixed(3) + ' s';
const incidentLabel = ({ id, drill, status }) =>
  `${drill ? 'Drill' : 'Lease'} · ${id.slice(0, 8)} · ${states[status]}`;

// Expiry is a deadline. The sweeper may record its decision later.
// Only an observed probe exit provides an actual crash timestamp.
export function recoverySteps(events) {
  const steps = [];
  let expired = false;
  for (const entry of events) {
    const { event, details } = entry;
    let title = titles[event] ?? event;
    if (event === 'claimed') {
      title = expired ? 'Reclaimed' : details.attempt === 1 ? 'Claimed' : 'Retry claimed';
      expired = false;
    }
    if (event === 'worker_exited') title = details.crashed ? 'Worker crashed' : 'Probe interrupted';
    if (details.reason === 'lease_expired') {
      expired = true;
      steps.push({ event: 'lease_expired', at: details.lease_until ?? entry.at,
        title: 'Lease expired', details });
    }
    steps.push({ ...entry, title });
  }
  return steps;
}

export function recoverySummary(job, steps) {
  const lastLoss = steps.findLastIndex(step => step.event === 'lease_expired' || step.event === 'worker_exited');
  const original = steps.slice(0, lastLoss + 1).findLast(s => s.event === 'claimed') ??
    steps.find(s => s.event === 'claimed');
  const lost = lastLoss < 0 ? null : steps[lastLoss];
  const exit = steps.find(s => s.event === 'worker_exited' && s.details.attempt === original?.details.attempt);
  const replacement = lost && steps.slice(lastLoss + 1).find(s => s.event === 'claimed');
  const start = exit?.details.crashed ? exit : lost;
  return { original, exit, lost, replacement,
    delay: replacement && start ? replacement.at - start.at : null,
    recovered: Boolean(replacement && job.status === 'succeeded') };
}

export function recoveryView({ request, inspectJob, lockConsole, connection, duration, describeEvent }) {
  const select = byId('incidents');
  const drill = byId('drill');
  const list = byId('trace-events');
  const slider = byId('seek-trace');
  const message = byId('recovery-message');
  const progress = byId('recovery-progress');
  const play = byId('play-trace');
  let generation = 0;
  let id, job, info, receivedAt, nextList, timer, player, countdown;
  let steps = [];
  let selected = null;
  let enabled = false;
  let starting = false;
  let stale = false;

  function stopPlayer() {
    clearInterval(player);
    player = null;
    play.textContent = '▶ Play timeline';
  }

  function close() {
    generation++;
    clearTimeout(timer);
    clearInterval(countdown);
    stopPlayer();
    selected = job = info = id = null;
    enabled = starting = stale = false;
    steps = [];
    list.replaceChildren();
    select.replaceChildren();
    message.textContent = '';
    byId('recovery-trace').hidden = byId('recovery-empty').hidden = byId('inspect-recovery').hidden = drill.hidden = true;
    for (const field of ['trace-title','trace-meta','trace-state','source-worker','source-note','target-worker',
      'target-note','step-title','step-detail','step-time','step-elapsed','step-count','recovery-note','recovery-time']) {
      byId(field).textContent = '';
    }
  }

  function inspect(index) {
    if (!steps.length) return;
    selected = index === null ? null : Math.max(0, Math.min(steps.length - 1, index));
    const n = selected ?? steps.length - 1;
    const step = steps[n];
    for (const [i, li] of Array.from(list.children).entries()) {
      li.firstElementChild.setAttribute('aria-pressed', String(i === n));
    }
    // Keep playback in view on small screens without scrolling the whole page.
    const row = list.children[n].getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    slider.max = steps.length - 1;
    slider.value = n;
    slider.setAttribute('aria-valuetext', `${n + 1} of ${steps.length}, ${step.title}`);
    byId('step-count').textContent = `Event ${n + 1} / ${steps.length}`;
    byId('step-title').textContent = step.title;
    byId('step-time').textContent = clock.format(step.at);
    byId('step-elapsed').textContent = elapsed(step.at - steps[0].at);
    byId('step-detail').textContent = step.event === 'lease_expired'
      ? `The lease held by ${step.details.worker_id} expired. FairSlot now rejects writes using that lease.`
      : describeEvent(step);
    byId('step-back').disabled = n === 0;
    byId('step-next').disabled = n === steps.length - 1;
    byId('follow-trace').disabled = selected === null;
    play.disabled = steps.length < 2;
  }

  function choose(index) { stopPlayer(); inspect(index); }
  list.onclick = event => {
    const button = event.target.closest('button');
    if (button) choose(Number(button.dataset.index));
  };
  slider.oninput = () => choose(Number(slider.value));
  byId('step-back').onclick = () => choose(Number(slider.value) - 1);
  byId('step-next').onclick = () => choose(Number(slider.value) + 1);
  byId('follow-trace').onclick = () => choose(null);
  play.onclick = () => {
    if (player) return stopPlayer();
    inspect(selected === null || selected === steps.length - 1 ? 0 : selected);
    play.textContent = 'Ⅱ Pause playback';
    player = setInterval(() => {
      if (selected + 1 === steps.length - 1) choose(null);
      else inspect(selected + 1);
    }, 1200);
  };

  function updateTime() {
    if (!job) return;
    const now = job.at + (performance.now() - receivedAt);
    const { exit, delay, lost } = info;
    let title = 'Elapsed time';
    let value = elapsed((terminal(job) ? steps.at(-1).at : now) - steps[0].at);
    let note = terminal(job) ? 'Since submission' : 'Awaiting dispatch';
    progress.hidden = true;
    if (delay !== null) {
      title = exit?.details.crashed ? 'Crash to reclaim' :
        lost.details.lease_until == null ? 'Detection to reclaim' : 'Expiry to reclaim';
      value = elapsed(delay);
      note = 'Includes retry delay and queue wait';
    } else if (!terminal(job)) {
      const deadline = job.status === 'running' ? job.lease_until : job.available_at;
      const remaining = Math.max(0, deadline - now);
      title = job.status === 'running' ? 'Lease remaining' : 'Retry delay';
      value = elapsed(remaining);
      note = job.status === 'running' ? remaining ? 'Waiting for renewal or expiry' : 'Waiting for the coordinator'
        : remaining ? 'Waiting for eligibility' : 'Waiting for a free worker';
      if (job.status === 'running' && exit && remaining) note = 'Worker stopped renewing its lease';
      if (job.status === 'queued' && !lost && !job.attempts) title = 'Until eligible';
      progress.hidden = !remaining || stale;
      progress.max = Math.max(1, job.status === 'running' ? job.lease_ms : deadline - steps.at(-1).at);
      progress.value = remaining;
    }
    byId('recovery-measure').textContent = title;
    byId('recovery-time').textContent = stale && !terminal(job) ? '—' : value;
    byId('recovery-note').textContent = stale ? 'Last known state' : note;
  }

  function show(data) {
    job = data;
    receivedAt = performance.now();
    steps = recoverySteps(job.events);
    info = recoverySummary(job, steps);
    const { original, exit, lost, replacement, recovered } = info;
    byId('recovery-trace').hidden = byId('inspect-recovery').hidden = false;
    byId('recovery-empty').hidden = true;
    byId('trace-title').textContent = (steps[0].details.drill ? 'Recovery drill' : 'Job') + ' · ' + job.id.slice(0, 8);
    const attempt = job.attempts ? `Attempt ${job.attempts} of ${job.max_attempts}` : 'Awaiting first claim';
    byId('trace-meta').textContent = `${job.tenant_id} · ${attempt} · ${duration(job.lease_ms)} lease`;
    const state = byId('trace-state');
    state.dataset.state = job.status;
    const label = recovered ? 'Recovered' : terminal(job) ? states[job.status] :
      job.status === 'queued' ? job.attempts ? 'Retry queued' : 'Queued' :
        replacement ? 'Reclaimed' : exit ? 'Awaiting expiry' : 'Running';
    if (state.textContent !== label) state.textContent = label;
    byId('source-worker').textContent = original?.details.worker_id ?? 'Waiting';
    byId('source-note').textContent = exit ? exit.details.crashed ? 'Crash confirmed' : 'Probe interrupted'
      : lost ? 'Lease expired' : original ? 'Attempt ' + original.details.attempt : 'No claim yet';
    const isIncident = lost || steps[0].details.drill;
    const target = isIncident ? replacement : steps.findLast(s => s.event === 'claimed');
    byId('target-label').textContent = isIncident ? 'Recovery worker' : 'Latest worker';
    byId('target-worker').textContent = target?.details.worker_id ?? (terminal(job) ? '—' : 'Waiting');
    byId('target-note').textContent = target ? 'Attempt ' + target.details.attempt +
      (replacement && target.details.worker_id === original?.details.worker_id ? ' · Same identity' : '')
      : terminal(job) ? 'No reassignment' : 'Awaiting a new claim';
    const changed = list.children.length !== steps.length;
    while (list.children.length < steps.length) {
      const index = list.children.length;
      const step = steps[index];
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.dataset.index = index;
      button.dataset.event = step.event;
      for (const text of [step.title, step.details.worker_id ?? job.tenant_id, '+' + elapsed(step.at - steps[0].at)]) {
        const span = document.createElement('span');
        span.textContent = text;
        button.append(span);
      }
      li.append(button);
      list.append(li);
    }
    if (changed) inspect(selected);
    updateTime();
    drill.disabled = starting || !terminal(job);
  }

  function populate(data) {
    enabled = data.enabled;
    drill.hidden = !enabled;
    drill.disabled = starting || Boolean(job && !terminal(job));
    byId('drill-description').textContent = enabled
      ? 'A drill stops one disposable worker. Your regular workers stay online and recover its test job.'
      : 'Review expired leases and reassignments recorded by the coordinator.';
    byId('recovery-hint').textContent = enabled
      ? 'Run a drill with an empty queue and at least one worker online. The test uses a real lease.'
      : 'Open a job from Overview and select View timeline to follow a running attempt.';
    const options = data.incidents.map(item => new Option(incidentLabel(item), item.id));
    if (!id) id = options[0]?.value;
    if (id && !options.some(o => o.value === id)) options.unshift(new Option('Job · ' + id.slice(0,8), id));
    if (!options.length) options.push(new Option('No incidents', ''));
    if (select.length !== options.length || options.some((o,i) => o.text !== select.options[i].text || o.value !== select.options[i].value)) {
      select.replaceChildren(...options);
    }
    select.disabled = !id;
    select.value = id || '';
    byId('recovery-empty').hidden = Boolean(id);
  }

  async function poll(version) {
    if (version !== generation) return;
    try {
      if (document.hidden) return;
      if (performance.now() >= nextList) {
        const data = await request('/api/recovery');
        if (version !== generation) return;
        populate(data);
        nextList = performance.now() + 5000;
      }
      if (id && (!job || !terminal(job))) {
        const data = await request('/api/recovery/' + id);
        if (version !== generation) return;
        const changed = data.status !== job?.status;
        stale = false;
        show(data);
        if (changed && info.lost && select.selectedOptions[0]) {
          select.selectedOptions[0].text = incidentLabel({ ...data, drill: steps[0].details.drill });
          nextList = 0;
        }
      }
      if (stale) {
        stale = false;
        updateTime();
      }
      if (message.dataset.error === 'poll') message.textContent = '';
      connection('online', 'Coordinator online');
    } catch (error) {
      if (version !== generation) return;
      if ([401,403].includes(error.status)) return lockConsole();
      stale = true;
      updateTime();
      message.dataset.error = 'poll';
      message.textContent = error.status === 404 ? 'Job not found. Choose another incident.' : 'Connection interrupted. Retrying…';
      connection('offline', 'Timeline unavailable');
    } finally {
      if (version === generation) timer = setTimeout(() => poll(version), job && !terminal(job) ? 500 : 2000);
    }
  }

  select.onchange = () => { location.hash = 'recovery/' + select.value; };
  byId('inspect-recovery').onclick = () => { if (id) void inspectJob(id); };
  drill.onclick = async () => {
    if (!enabled || starting) return;
    const version = generation;
    starting = drill.disabled = true;
    message.textContent = 'Starting test worker…';
    message.dataset.error = '';
    try {
      const result = await request('/api/recovery', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (version === generation) location.hash = 'recovery/' + result.id;
    } catch (error) {
      if (version !== generation) return;
      if (error.status === 401) return lockConsole();
      message.textContent = error.message;
      starting = drill.disabled = false;
      nextList = 0;
    }
  };
  return {
    close,
    open(jobId) {
      id = jobId;
      nextList = 0;
      countdown = setInterval(() => { if (!document.hidden && job && !terminal(job)) updateTime(); }, 100);
      void poll(generation);
    },
  };
}
