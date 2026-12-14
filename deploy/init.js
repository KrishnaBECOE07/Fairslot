import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { issueCredential } from '../src/auth.js';

// Only this one-shot service mounts the complete set of local credentials.
const stateFile = '/setup/state/secrets.json';
const password = () => randomBytes(32).toString('hex');
const workers = ['worker-1', 'worker-2', 'worker-3'];

function save(path, value, mode = 0o600) {
  const temp = path + '.tmp';
  writeFileSync(temp, value, { mode });
  renameSync(temp, path);
}

if (!existsSync(stateFile)) {
  if (process.argv[2]) throw new Error('Start the Compose stack first.');
  save(stateFile, JSON.stringify({
    admin: password(), database: password(), grafana: password(),
    operator: issueCredential('operator', 'compose'),
    monitor: issueCredential('monitor', 'prometheus'),
    workers: workers.map(id => issueCredential('worker', id, 2)),
  }));
}
const secrets = JSON.parse(readFileSync(stateFile, 'utf8'));
if (process.argv[2] === 'operator') {
  console.log(secrets.operator.key);
} else if (process.argv[2] === 'grafana') {
  console.log(secrets.grafana);
} else if (process.argv[2]) {
  throw new Error('Unknown credential name.');
} else {
  // Each consumer gets a separate read-only volume. Third-party images use other UIDs.
  save('/setup/database/admin-password', secrets.admin, 0o644);
  if (!/^[0-9a-f]{64}$/.test(secrets.database)) throw new Error('Invalid generated database password.');
  save('/setup/database/01-app.sql', `CREATE ROLE fairslot LOGIN PASSWORD '${secrets.database}';
GRANT CONNECT ON DATABASE fairslot TO fairslot;
GRANT USAGE, CREATE ON SCHEMA public TO fairslot;
`, 0o644);
  save('/setup/coordinator/url', `postgresql://fairslot:${secrets.database}@postgres:5432/fairslot`);
  const identities = [secrets.operator, secrets.monitor, ...secrets.workers];
  save('/setup/coordinator/credentials.json', JSON.stringify(identities.map(item => item.credential)));
  workers.forEach((id, i) => save('/setup/' + id + '/key', secrets.workers[i].key));
  save('/setup/monitor/key', secrets.monitor.key, 0o644);
  save('/setup/grafana/password', secrets.grafana, 0o644);
  console.log('Local service credentials ready.');
}
