import { readFileSync } from 'node:fs';
import { renderPage, routes } from '../web/public/pages.js';

// Only these browser modules and generated pages may reach the public host.
const assets = [
  'src/cost.js', 'src/cost-study.js', 'web/public/cost-lab.js',
  'web/public/ui.css', 'web/public/geist.woff2', 'web/public/geist-LICENSE.txt',
  'web/public/main.js', 'web/public/sandbox.js', 'web/public/theme.css',
  'web/public/lab.css', 'web/public/lab.js', 'web/public/lab-worker.js', 'src/lab.js',
  'web/public/charts.css', 'web/public/charts.js', 'web/public/recording.js', 'web/public/replay.js',
  'web/public/mark.svg', 'web/public/preview.jpg', 'src/policy.js', 'src/scenario.js',
];
const types = {
  css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', html: 'text/html',
  woff2: 'font/woff2', txt: 'text/plain', jpg: 'image/jpeg',
};

export function publicSite({ local = false } = {}) {
  const files = new Map();
  for (const path of assets) files.set(path, readFileSync(new URL('../' + path, import.meta.url)));
  for (const page of Object.keys(routes)) {
    const home = page === 'home';
    files.set(home ? 'index.html' : page + '/index.html', renderPage(page, home ? './' : '../', local));
  }
  return files;
}

export function publicRoutes() {
  const paths = new Map();
  for (const [path, body] of publicSite({ local: true })) {
    const mime = types[path.split('.').at(-1)];
    const entry = { body, type: mime.startsWith('text/') ? mime + '; charset=utf-8' : mime };
    paths.set('/' + path, entry);
    if (path.endsWith('index.html')) {
      const route = '/' + path.slice(0, -'index.html'.length);
      paths.set(route, entry);
      if (route !== '/') paths.set(route.slice(0, -1), entry);
    }
  }
  return paths;
}
