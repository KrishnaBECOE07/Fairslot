import { randomUUID } from 'node:crypto';

const levels = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function requestId(value) {
  return typeof value === 'string' && identifier.test(value) && !value.startsWith('fs_') ? value : randomUUID();
}

export function errorFields(error) {
  return {
    error_type: typeof error?.name === 'string' && identifier.test(error.name) ? error.name : 'Error',
    ...(typeof error?.code === 'string' && identifier.test(error.code) && { error_code: error.code }),
    ...(Number.isInteger(error?.status) && { status: error.status }),
  };
}

export function createLogger(service, { level = process.env.FAIRSLOT_LOG_LEVEL || 'info', write = console.log } = {}) {
  if (!Object.hasOwn(levels, level)) throw new Error('FAIRSLOT_LOG_LEVEL must be debug, info, warn, error or silent.');
  return (severity, event, fields = {}) => {
    if (levels[severity] < levels[level]) return;
    write(JSON.stringify({ timestamp: new Date().toISOString(), level: severity, service, event, ...fields }));
  };
}
