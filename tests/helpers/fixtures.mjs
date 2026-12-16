/** Utilidades compartilhadas pelos testes. */
import { cp, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function makeTempDir(prefix = 'vgc-hub-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function cleanupTempDir(dir) {
  await rm(dir, { recursive: true, force: true });
}

export async function writeFixtureFile(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

export async function copyDir(src, dest) {
  await cp(src, dest, { recursive: true, force: true });
}

/**
 * Cria um app fixture mínimo (sem dependências do npm) que passa pelo pipeline
 * do Hub: package.json + script de build próprio que copia src/ e public/.
 * O build do fixture simula o Vite aplicando `--base=/<slug>/` nos assets.
 */
export async function createFixtureApp(dir, { slug, extraApiSource = '', extraSrc = '' } = {}) {
  await writeFixtureFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: `fixture-${slug}`,
        private: true,
        version: '1.0.0',
        type: 'module',
        scripts: { build: 'node build.mjs' },
      },
      null,
      2,
    ),
  );

  await writeFixtureFile(
    path.join(dir, 'build.mjs'),
    `import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const baseArg = args.find((arg) => arg.startsWith('--base=')) ?? '--base=/';
const base = baseArg.slice('--base='.length);
const slug = base.replace(/^\\/|\\/$/g, '');
const dist = path.resolve('dist');
await rm(dist, { recursive: true, force: true });
await mkdir(path.join(dist, 'assets'), { recursive: true });

const appJs = await readFile('src/app.js', 'utf8');
await writeFile(
  path.join(dist, 'assets', 'app.js'),
  'document.documentElement.dataset.hubBase = ' + JSON.stringify(base) + ';\\n' + appJs,
);

const html = await readFile('index.html', 'utf8');
const withAssets = html
  .replaceAll('/src/app.js', base + 'assets/app.js')
  .replaceAll('__SLUG__', slug);
await writeFile(path.join(dist, 'index.html'), withAssets);

try {
  await cp('public', dist, { recursive: true });
} catch {
  // sem public/
}
`,
  );

  await writeFixtureFile(
    path.join(dir, 'index.html'),
    `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <title>Fixture ${slug}</title>
    <link rel="icon" href="/favicon.svg" />
    <meta property="og:image" content="/social-card.svg" />
    <script type="module" src="/src/app.js"></script>
  </head>
  <body>
    <h1>Fixture ${slug}</h1>
    <img src="/logo.svg" alt="logo" />
    <a href="/${slug}/eventos/2027-stuttgart">Deep link</a>
  </body>
</html>
`,
  );

  await writeFixtureFile(
    path.join(dir, 'public', 'favicon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>',
  );
  await writeFixtureFile(
    path.join(dir, 'public', 'logo.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>',
  );
  await writeFixtureFile(
    path.join(dir, 'public', 'social-card.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="4" height="4"/></svg>',
  );

  await writeFixtureFile(
    path.join(dir, 'src', 'app.js'),
    `// frontend fixture: strings de API e storage que o codemod deve isolar
export const endpoints = {
  hello: fetch('/api/hello').then((r) => r.json()),
  withQuery: (id) => fetch(\`/api/items?id=\${encodeURIComponent(id)}\`),
  prefixed: fetch('/api/${slug}/hello'),
  external: fetch('https://example.com/api/not-rewritten'),
  external2: fetch("https://example.com/api/other"),
};
export function readPrefs() {
  const a = localStorage.getItem('vgc_selected_combo_teams');
  const b = window.localStorage.getItem("vgc_pokemon_copies");
  const c = sessionStorage['vgc_session'];
  return { a, b, c };
}
export function savePrefs(value) {
  localStorage.setItem('vgc_selected_combo_teams', value);
  sessionStorage.setItem('vgc_session', value);
}
${extraSrc}`,
  );

  await writeFixtureFile(
    path.join(dir, 'lib', 'util.mjs'),
    `export function describeEnv(prefixName) {
  return {
    url: process.env.UPSTASH_REDIS_REST_URL ?? null,
    token: process.env.UPSTASH_REDIS_REST_TOKEN ?? null,
    cron: process.env.CRON_SECRET ?? null,
    seed: process.env.SEED_SECRET ?? null,
    kvUrl: process.env.KV_REST_API_URL ?? null,
    prefixedOnly: process.env[prefixName] ?? null,
  };
}
`,
  );

  await writeFixtureFile(
    path.join(dir, 'api', 'hello.ts'),
    `import { describeEnv } from '../lib/util.mjs';

export default async function handler(req: any, res: any) {
  const envKeys = Object.keys(process.env).sort();
  if (req.method === 'POST') {
    return res.status(200).json({ received: req.body, method: req.method, env: describeEnv('FIXTURE_ECHO'), envKeys });
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.status(200).json({ ok: true, query: req.query, env: describeEnv('FIXTURE_ECHO'), envKeys });
}
`,
  );

  await writeFixtureFile(
    path.join(dir, 'api', 'items.ts'),
    `export default async function handler(req: any, res: any) {
  const id = Array.isArray(req.query?.id) ? req.query.id[0] : req.query?.id;
  res.status(200).json({ id: id ?? null });
}
`,
  );

  await writeFixtureFile(
    path.join(dir, 'api', 'events', '[slug].ts'),
    `export default async function handler(req: any, res: any) {
  const slug = Array.isArray(req.query?.slug) ? req.query.slug[0] : req.query?.slug;
  res.status(200).json({
    slug: slug ?? null,
    extra: req.query?.extra ?? null,
    method: req.method,
    origin: req.headers['x-test-origin'] ?? null,
  });
}
`,
  );

  if (extraApiSource) {
    await writeFixtureFile(path.join(dir, 'api', 'extra.ts'), extraApiSource);
  }
}
