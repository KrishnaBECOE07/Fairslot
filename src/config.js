import { parseCredentials, readSecret } from './auth.js';
import { integer } from './validation.js';

export function costMode(value = 'observe') {
  if (!['static', 'observe', 'adaptive'].includes(value)) {
    throw new Error('FAIRSLOT_COST_MODE must be static, observe or adaptive.');
  }
  return value;
}

export function productionMode(env) {
  const mode = env.FAIRSLOT_MODE ?? (env.NODE_ENV === 'production' ? 'production' : 'demo');
  if (!['demo', 'production'].includes(mode)) throw new Error('FAIRSLOT_MODE must be demo or production.');
  if (mode === 'production' && env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Production requires TLS certificate verification.');
  }
  return mode === 'production';
}

export function revision(env) {
  const sha = env.FAIRSLOT_BUILD_SHA ?? 'local';
  if (sha !== 'local' && !/^[a-f0-9]{7,64}$/.test(sha)) throw new Error('Invalid FAIRSLOT_BUILD_SHA.');
  return sha;
}

function credentialsFor(env) {
  const value = readSecret('FAIRSLOT_CREDENTIALS', env);
  if (value === undefined) return null;
  try {
    return parseCredentials(JSON.parse(value));
  } catch {
    // JSON syntax errors can contain fragments of a secret.
    throw new Error('Invalid FAIRSLOT_CREDENTIALS. Supply scoped credential records with digests.');
  }
}

export function coordinatorConfig(env = process.env) {
  const production = productionMode(env);
  const credentials = credentialsFor(env);
  const databaseUrl = readSecret('FAIRSLOT_DATABASE_URL', env);
  const publicOrigin = env.FAIRSLOT_PUBLIC_ORIGIN;
  const key = env.FAIRSLOT_KEY;
  if (key && credentials) throw new Error('Clear the legacy FAIRSLOT_KEY when using scoped credentials.');
  if (databaseUrl && !['postgres:', 'postgresql:'].includes(URL.parse(databaseUrl)?.protocol)) {
    throw new Error('Expected a PostgreSQL URL for FAIRSLOT_DATABASE_URL.');
  }
  if (publicOrigin) {
    const url = URL.parse(publicOrigin);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== publicOrigin) {
      throw new Error('FAIRSLOT_PUBLIC_ORIGIN must be an HTTP or HTTPS origin without a trailing slash.');
    }
  }
  if (production) {
    if (!credentials)
      throw new Error('Production requires scoped FAIRSLOT_CREDENTIALS or FAIRSLOT_CREDENTIALS_FILE.');
    if (!databaseUrl || env.FAIRSLOT_DB)
      throw new Error(
        'Production requires PostgreSQL. Set FAIRSLOT_DATABASE_URL or its file and clear FAIRSLOT_DB.',
      );
    if (!publicOrigin?.startsWith('https://'))
      throw new Error('Production requires an HTTPS FAIRSLOT_PUBLIC_ORIGIN.');
    if (env.FAIRSLOT_RECOVERY_DRILLS === '1') throw new Error('Recovery drills are disabled in production.');
  }
  return {
    production,
    credentials,
    publicOrigin,
    key,
    databaseUrl,
    revision: revision(env),
    costMode: costMode(env.FAIRSLOT_COST_MODE),
    host: env.FAIRSLOT_HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
    port: integer(Number(env.FAIRSLOT_PORT ?? env.PORT ?? 4317), production ? 1 : 0, 65535, 'port'),
    filename: env.FAIRSLOT_DB,
    recoveryDrills: env.FAIRSLOT_RECOVERY_DRILLS === '1',
    leaseMs: integer(Number(env.FAIRSLOT_LEASE_MS ?? 6000), 900, 300000, 'FAIRSLOT_LEASE_MS'),
    agingMs: integer(Number(env.FAIRSLOT_AGING_MS ?? 30000), 0, 3600000, 'FAIRSLOT_AGING_MS'),
    retentionDays: integer(Number(env.FAIRSLOT_RETENTION_DAYS ?? 0), 0, 3650, 'FAIRSLOT_RETENTION_DAYS'),
  };
}

export function workerConfig(env = process.env) {
  const production = productionMode(env);
  const urls = env.FAIRSLOT_URLS ?? env.FAIRSLOT_URL;
  const scoped = readSecret('FAIRSLOT_WORKER_KEY', env);
  if (
    production &&
    (!urls || !env.FAIRSLOT_WORKER_ID || !/^fs_[A-Za-z0-9_-]{43}$/.test(scoped ?? '') || env.FAIRSLOT_KEY)
  ) {
    throw new Error(
      'Production workers require coordinator URLs, FAIRSLOT_WORKER_ID and a scoped worker key.',
    );
  }
  const coordinators = (urls ?? 'http://127.0.0.1:4317').split(',').map((entry) => {
    const url = URL.parse(entry.trim());
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    ) {
      throw new Error('Coordinator URLs must be HTTP or HTTPS origins without credentials.');
    }
    if (production && url.protocol !== 'https:' && env.FAIRSLOT_PRIVATE_NETWORK !== '1') {
      throw new Error('Production worker URLs require HTTPS unless FAIRSLOT_PRIVATE_NETWORK=1.');
    }
    return url;
  });
  return {
    coordinators,
    production,
    key: scoped ?? env.FAIRSLOT_KEY,
    drainMs: integer(Number(env.FAIRSLOT_DRAIN_MS ?? 70000), 1000, 300000, 'FAIRSLOT_DRAIN_MS'),
  };
}
