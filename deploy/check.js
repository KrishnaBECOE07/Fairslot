import { readFileSync } from 'node:fs';

if (process.argv[2] === 'worker') {
  const lastContact = Number(readFileSync(process.env.FAIRSLOT_WORKER_HEALTH_FILE, 'utf8'));
  if (!Number.isFinite(lastContact) || Date.now() - lastContact > 15_000) process.exitCode = 1;
} else {
  const response = await fetch('http://127.0.0.1:4317/ready', { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) process.exitCode = 1;
}
