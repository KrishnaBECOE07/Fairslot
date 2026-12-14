import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ApiError, identifier, integer, object } from './validation.js';

const roles = ['tenant', 'operator', 'worker', 'monitor'];
const tokenPattern = /^fs_[A-Za-z0-9_-]{43}$/;

function digest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function identity(record) {
  object(record, 'Credential');
  const { role, id } = record;
  if (!roles.includes(role)) throw new Error('Credential role must be tenant, operator, worker or monitor.');
  identifier(id, 'Credential id');
  return role === 'worker'
    ? { role, id, max_slots: integer(record.max_slots ?? 64, 1, 64, 'max_slots') }
    : { role, id };
}

export function issueCredential(role, id, maxSlots) {
  const principal = identity({ role, id, max_slots: maxSlots });
  const key = `fs_${randomBytes(32).toString('base64url')}`;
  return { key, credential: { ...principal, digest: digest(key) } };
}

export function loadCredentials(filename) {
  return filename ? parseCredentials(JSON.parse(readFileSync(filename, 'utf8'))) : null;
}

export function readSecret(name, env = process.env) {
  const file = env[name + '_FILE'];
  if (!file) return env[name];
  if (env[name]) throw new Error(`Set only one of ${name} and ${name}_FILE.`);
  const value = readFileSync(file, 'utf8').trim();
  if (!value) throw new Error(`${name}_FILE is empty.`);
  return value;
}

export function parseCredentials(records) {
  if (!Array.isArray(records) || !records.length) throw new Error('Provide a nonempty credential array.');
  const byDigest = new Map();
  for (const record of records) {
    const principal = identity(record);
    if (typeof record.digest !== 'string' || !/^[0-9a-f]{64}$/.test(record.digest) || byDigest.has(record.digest)) {
      throw new Error('Each credential requires a unique SHA-256 digest in lowercase hexadecimal.');
    }
    if ('key' in record) throw new Error('Store only the digest in the credential file.');
    byDigest.set(record.digest, Object.freeze(principal));
  }
  if (!records.some(({ role }) => role === 'operator')) throw new Error('Configure at least one operator credential.');
  return byDigest;
}

export function makeAuthenticator(credentials, legacyKey) {
  const legacyDigest = legacyKey ? Buffer.from(digest(`Bearer ${legacyKey}`), 'hex') : null;
  return (header = '') => {
    if (credentials) {
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const principal = tokenPattern.test(token) ? credentials.get(digest(token)) : null;
      if (principal) return principal;
    } else if (!legacyDigest || timingSafeEqual(legacyDigest, Buffer.from(digest(header), 'hex'))) {
      return { role: 'local', id: legacyDigest ? 'local-shared-key' : 'local-demo' };
    }
    throw new ApiError(401, 'A valid FairSlot bearer key is required.');
  };
}

export function requireRole(principal, ...allowed) {
  if (principal.role !== 'local' && !allowed.includes(principal.role)) {
    throw new ApiError(403, 'This identity cannot perform that action.');
  }
}
