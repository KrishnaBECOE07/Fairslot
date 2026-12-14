import { measurement, mountCharts } from '/web/public/charts.js';

export function liveView({ request, lockConsole, connection }) {
  const byId = id => document.getElementById(id);
  const root = byId('live-plots');
  const status = byId('live-status');
  const toggle = byId('live-toggle');
  const windowSize = byId('live-window');
  const slider = byId('live-position');
  const stamp = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const samples = [];
  const points = [];
  let version = 0, timer, paused = false, visible = false, selected = null, render;

  function draw() {
    if (!samples.length) return;
    const oldest = samples.at(-1).at - Number(windowSize.value) * 1000;
    const first = samples.findIndex(s => s.at >= oldest);
    const index = Math.max(first, selected ?? samples.length - 1);
    slider.min = first;
    slider.max = samples.length - 1;
    slider.disabled = first === samples.length - 1;
    slider.value = index;
    toggle.disabled = false;
    const time = stamp.format(samples[index].at);
    slider.setAttribute('aria-valuetext', time);
    status.textContent = (paused ? 'Paused · ' : 'Live · ') + time;
    render(samples.slice(first), points.slice(first), index - first, samples[index]);
  }

  function stop() {
    version++;
    clearTimeout(timer);
  }

  async function poll(current) {
    if (!visible || current !== version || paused || document.hidden) return;
    try {
      const sample = await request('/api/metrics');
      if (current !== version) return;
      const last = samples.at(-1);
      if (last && (sample.source !== last.source || sample.at < last.at)) {
        samples.length = points.length = 0;
      }
      if (sample.at !== samples.at(-1)?.at) {
        samples.push(sample);
        points.push(measurement(samples, samples.length - 1, sample));
        while (samples.length > 301 || sample.at - samples[0].at > 300000) {
          samples.shift();
          points.shift();
        }
      }
      draw();
      connection('online', 'Coordinator online');
    } catch (error) {
      if (current !== version) return;
      if ([401, 403].includes(error.status)) return lockConsole();
      connection('offline', 'Metrics unavailable');
      status.textContent = 'Updates interrupted · retrying…';
    } finally {
      if (current === version) timer = setTimeout(() => poll(current), 1000);
    }
  }

  function pause(value) {
    stop();
    paused = value;
    toggle.textContent = value ? 'Resume live' : 'Pause';
    if (!value) selected = null;
    draw();
    if (!paused) void poll(version);
  }

  windowSize.onchange = () => {
    selected = null;
    draw();
  };
  slider.oninput = () => {
    selected = Number(slider.value);
    pause(true);
  };
  toggle.onclick = () => pause(!paused);
  document.addEventListener('visibilitychange', () => {
    stop();
    if (!document.hidden) void poll(version);
  });

  return {
    open() {
      visible = true;
      render ??= mountCharts(root, slider);
      status.textContent = 'Connecting…';
      toggle.disabled = !samples.length;
      slider.disabled = true;
      pause(false);
    },
    close(clear = false) {
      visible = false;
      stop();
      if (clear) {
        samples.length = points.length = 0;
        selected = render = null;
        status.textContent = '';
        slider.removeAttribute('aria-valuetext');
        root.replaceChildren();
      }
    },
  };
}
