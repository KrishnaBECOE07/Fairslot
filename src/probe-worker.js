// One isolated wait handler. This process has no coordinator credentials and cannot pull other work.
import { defaultHandlers, executeJob } from './handlers.js';

const [id, duration, delay] = process.argv.slice(2);
if (!id || !Number.isInteger(Number(delay)) || !Number.isInteger(Number(duration))) {
  throw new Error('A probe must be started by the recovery drill.');
}
const job = { id, tenant_id: 'orbit', kind: 'wait', attempts: 1, payload: { duration_ms: Number(duration) } };
setTimeout(() => process.exit(70), Number(delay));
await executeJob(defaultHandlers, job, new AbortController().signal);
