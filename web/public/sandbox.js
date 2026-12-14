import { selectTenant, chargeService } from '../../src/policy.js';
import { tenants } from '../../src/scenario.js';

export const tickMs = 250;
const leaseTicks = 6;
const retryTicks = 2;

// One tick advances the virtual clock. The browser models fixed batches, not network I/O.
export function createSandbox(slots = 4) {
  if (!Number.isInteger(slots) || slots < 2 || slots > 6) throw new RangeError('Choose 2–6 workers.');
  const queues = tenants.map((tenant, index) => ({
    ...tenant, virtual_service: 0, last_dispatch: 0, jobs: [], running: 0, completed: 0,
    size: [90, 12, 8, 5][index],
  }));
  const jobs = [];
  for (const queue of queues) {
    for (let i = 0; i < queue.size; i++) {
      const job = {
        id: jobs.length + 1, tenant: queue.id, duration: 2 + i % 3, status: 'queued',
        events: [{ at: 0, message: 'Submitted to ' + queue.name + '.' }],
      };
      queue.jobs.push(job);
      jobs.push(job);
    }
  }
  const workers = Array.from({ length: slots }, (_, i) => ({ id: i + 1, online: true, job: null }));
  const state = { time: 0, dispatches: 0, completed: 0, floor: 0, workers, jobs, queues, fault: null, history: [] };
  const record = (job, message) => job.events.push({ at: state.time, message });

  function crash() {
    if (state.fault) return false;
    const worker = workers.find((entry) => entry.job);
    if (!worker) return false;
    worker.online = false;
    const { job } = worker;
    worker.job = null;
    job.status = 'leased';
    state.fault = { worker: worker.id, job, at: state.time, expires: state.time + leaseTicks };
    record(job, 'Worker ' + worker.id + ' went offline. Its lease still holds the tenant slot.');
    return true;
  }

  function advance() {
    if (state.completed === jobs.length) return;
    state.time++;
    for (const worker of workers) {
      const job = worker.job;
      if (!job || job.finishAt > state.time) continue;
      const queue = queues.find((q) => q.id === job.tenant);
      queue.running--;
      queue.completed++;
      state.completed++;
      job.status = 'succeeded';
      record(job, 'Worker ' + worker.id + ' completed the job.');
      worker.job = null;
    }
    const fault = state.fault;
    if (fault && state.time === fault.expires) {
      queues.find((q) => q.id === fault.job.tenant).running--;
      fault.job.status = 'backoff';
      record(fault.job, 'Lease expired. Retry scheduled in 500 ms.');
    }
    if (fault && state.time === fault.expires + retryTicks) {
      fault.job.status = 'queued';
      queues.find((q) => q.id === fault.job.tenant).jobs.unshift(fault.job);
      record(fault.job, 'Retry eligible for dispatch.');
    }
    for (const worker of workers) {
      if (!worker.online || worker.job) continue;
      const eligible = queues.filter((q) => q.jobs.length && q.running < q.max_running);
      const winner = selectTenant(eligible, state.floor);
      if (!winner) break;
      const { tenant: queue, service } = winner;
      const job = queue.jobs.shift();
      state.floor = service;
      queue.virtual_service = chargeService(service, 1, queue.weight);
      queue.last_dispatch = ++state.dispatches;
      queue.running++;
      job.status = 'running';
      job.finishAt = state.time + job.duration;
      worker.job = job;
      if (fault?.job === job) fault.reclaimed = state.time;
      record(job, 'Worker ' + worker.id + ' claimed dispatch #' + state.dispatches +
        '. ' + queue.name + ' had the lowest effective service among ' + eligible.length +
        ' eligible ' + (eligible.length === 1 ? 'tenant' : 'tenants') + '. Service ' +
        service + ' → ' + queue.virtual_service + ' (cost 1 ÷ weight ' + queue.weight + ').');
      state.history.unshift({ job, worker: worker.id, at: state.time, number: state.dispatches });
    }
  }
  return { state, advance, crash };
}
