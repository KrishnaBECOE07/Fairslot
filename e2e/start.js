// Never inherit an operator's database, credentials or custom handler module.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('FAIRSLOT_')) delete process.env[name];
}
Object.assign(process.env, {
  FAIRSLOT_MODE: 'demo',
  FAIRSLOT_PORT: '4497',
  FAIRSLOT_DB: ':memory:',
  FAIRSLOT_LEASE_MS: '2400',
  FAIRSLOT_LOG_LEVEL: 'error',
});
await import('../scripts/demo.js');
