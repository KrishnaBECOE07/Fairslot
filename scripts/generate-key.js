import { issueCredential } from '../src/auth.js';

const [role, id, slots, ...extra] = process.argv.slice(2);
if (!role || !id || extra.length || (slots !== undefined && role !== 'worker')) {
  throw new Error('Usage: npm run key:generate -- <tenant|operator|worker|monitor> <id> [worker max slots]');
}
console.log(JSON.stringify(issueCredential(role, id, slots === undefined ? undefined : Number(slots)), null, 2));
