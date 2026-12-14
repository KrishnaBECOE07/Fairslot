import { mkdirSync, writeFileSync } from 'node:fs';
import { publicSite } from '../src/public-site.js';

const files = publicSite();
for (const [name, contents] of files) {
  const url = new URL('../dist/' + name, import.meta.url);
  mkdirSync(new URL('.', url), { recursive: true });
  writeFileSync(url, contents);
}
console.log('Built ' + files.size + ' public demo files in dist/.');
