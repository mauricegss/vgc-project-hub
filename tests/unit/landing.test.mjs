import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { normalizeRegistry } from '../../scripts/lib/registry.mjs';
import { computeSiteEnv } from '../../scripts/lib/env.mjs';
import { buildManifest, generateHubStatic } from '../../scripts/lib/landing.mjs';
import { ROOT, makeTempDir, cleanupTempDir } from '../helpers/fixtures.mjs';

function demoRegistry() {
  return normalizeRegistry({
    hub: {
      name: 'VGC Project Hub',
      tagline: 'Central de ferramentas',
      description: 'Descrição do Hub com <tags> & aspas.',
      version: '1.2.3',
    },
    sites: [
      {
        slug: 'alpha',
        status: 'live',
        title: 'Alpha <App>',
        tagline: 'Tagline alpha',
        description: 'Descrição alpha & cia',
        tags: ['Vite', 'Redis'],
        accent: '#6b8cff',
        icon: 'shield',
        repo: 'https://github.com/example/alpha',
        env: { provide: ['UPSTASH_REDIS_REST_URL'], share: ['CRON_SECRET'] },
        crons: [{ path: '/api/alpha/sync', schedule: '0 6 * * *' }],
      },
      {
        slug: 'beta',
        status: 'soon',
        title: 'Beta',
        tagline: 'Em breve',
        description: 'Ainda não publicado',
        accent: '#f59e0b',
        icon: 'trophy',
      },
    ],
  });
}

const endpoints = [
  {
    key: 'events/[slug]',
    publicPath: '/api/alpha/events/:slug',
    isDynamic: true,
    params: ['slug'],
    maxDuration: 60,
  },
  { key: 'hello', publicPath: '/api/alpha/hello', isDynamic: false, params: [], maxDuration: 45 },
];

test('buildManifest reflete sites live e soon com commits, endpoints e crons', () => {
  const registry = demoRegistry();
  const alpha = registry.sites.find((site) => site.slug === 'alpha');
  const builtSites = [
    {
      slug: 'alpha',
      commit: 'abc123def456',
      builtAt: '2026-12-16T06:00:00.000Z',
      env: computeSiteEnv(alpha, registry),
      endpoints,
    },
  ];
  const manifest = buildManifest({
    hub: registry.hub,
    registry,
    builtSites,
    generatedAt: '2026-12-16T06:00:00.000Z',
  });

  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.hub.name, 'VGC Project Hub');
  assert.equal(manifest.sites.length, 2);

  const alphaEntry = manifest.sites.find((site) => site.slug === 'alpha');
  assert.equal(alphaEntry.status, 'live');
  assert.equal(alphaEntry.commit, 'abc123def456');
  assert.equal(alphaEntry.repo, 'https://github.com/example/alpha');
  assert.equal(alphaEntry.apiBase, '/api/alpha');
  assert.equal(alphaEntry.envPrefix, 'ALPHA_');
  assert.deepEqual(alphaEntry.env.share, ['CRON_SECRET']);
  assert.deepEqual(alphaEntry.env.provide, [
    { name: 'UPSTASH_REDIS_REST_URL', envVar: 'ALPHA_UPSTASH_REDIS_REST_URL' },
  ]);
  assert.deepEqual(alphaEntry.endpoints, [
    {
      key: 'events/[slug]',
      path: '/api/alpha/events/:slug',
      dynamic: true,
      params: ['slug'],
      maxDuration: 60,
    },
    { key: 'hello', path: '/api/alpha/hello', dynamic: false, params: [], maxDuration: 45 },
  ]);
  assert.deepEqual(alphaEntry.crons, [{ path: '/api/alpha/sync', schedule: '0 6 * * *' }]);

  const betaEntry = manifest.sites.find((site) => site.slug === 'beta');
  assert.equal(betaEntry.status, 'soon');
  assert.equal('commit' in betaEntry, false);
  assert.equal('endpoints' in betaEntry, false);
});

test('generateHubStatic gera landing, 404, manifesto e assets do Hub', async () => {
  const outDir = await makeTempDir();
  try {
    const outputDir = path.join(outDir, '.vercel', 'output');
    const registry = demoRegistry();
    const alpha = registry.sites.find((site) => site.slug === 'alpha');
    const generatedAt = '2026-12-16T06:00:00.000Z';
    const manifest = await generateHubStatic({
      hubDir: path.join(ROOT, 'hub'),
      outputDir,
      registry,
      builtSites: [
        {
          slug: 'alpha',
          commit: 'deadbeef',
          builtAt: generatedAt,
          env: computeSiteEnv(alpha, registry),
          endpoints,
        },
      ],
      generatedAt,
    });

    const staticDir = path.join(outputDir, 'static');
    const index = await readFile(path.join(staticDir, 'index.html'), 'utf8');
    assert.ok(index.includes('href="/alpha/"'));
    assert.ok(index.includes('Abrir Alpha &lt;App&gt;'));
    assert.ok(index.includes('Descrição do Hub com &lt;tags&gt; &amp; aspas.'));
    assert.ok(index.includes('href="/_hub/styles.css"'));
    assert.ok(index.includes('src="/_hub/landing.js"'));
    assert.ok(index.includes('href="/_hub/favicon.svg"'));
    assert.ok(index.includes('1 ferramenta'));
    assert.ok(index.includes('© 2026'));
    assert.ok(index.includes('Em breve'));
    assert.ok(index.includes('class="card" href="/alpha/"'));
    assert.ok(index.includes('class="card card--soon"'));
    assert.ok(!index.includes('href="/beta/"'));
    assert.ok(!index.includes('href="/beta"'));
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(index), 'não deve sobrar placeholder');
    assert.ok(!index.includes('card__tags'), 'cards de produto não listam stack');

    const notFound = await readFile(path.join(staticDir, '404.html'), 'utf8');
    assert.ok(notFound.includes('href="/"'));
    assert.ok(notFound.includes('Erro 404'));
    assert.ok(notFound.includes('Voltar ao VGC Project Hub'));
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(notFound));

    const manifestOnDisk = JSON.parse(
      await readFile(path.join(staticDir, 'hub-manifest.json'), 'utf8'),
    );
    assert.deepEqual(manifestOnDisk, manifest);

    for (const asset of ['styles.css', 'landing.js', 'favicon.svg']) {
      const content = await readFile(path.join(staticDir, '_hub', asset), 'utf8');
      assert.ok(content.length > 0, `${asset} não pode ser vazio`);
    }
  } finally {
    await cleanupTempDir(outDir);
  }
});
