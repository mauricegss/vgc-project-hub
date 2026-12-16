import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { discoverEndpoints, routeForEndpoint } from '../../scripts/lib/endpoints.mjs';
import { normalizeRegistry } from '../../scripts/lib/registry.mjs';
import { makeTempDir, cleanupTempDir, writeFixtureFile } from '../helpers/fixtures.mjs';

function demoRegistry(extra = {}) {
  return normalizeRegistry({
    sites: [
      {
        slug: 'demo',
        status: 'live',
        title: 'Demo',
        repo: 'https://github.com/example/demo',
        ...extra,
      },
    ],
  });
}

test('routeForEndpoint: estático sem query, dinâmico com grupo nomeado', () => {
  assert.deepEqual(
    routeForEndpoint('my-teams', [
      { type: 'static', raw: 'teams' },
    ]),
    {
      src: '^/api/my-teams/teams/?$',
      dest: '/api/my-teams/__router?__vgc_route=dGVhbXM',
      dynamic: false,
    },
  );
  assert.deepEqual(
    routeForEndpoint('top-teams', [
      { type: 'static', raw: 'events' },
      { type: 'param', raw: '[slug]', name: 'slug' },
    ]),
    {
      src: '^/api/top-teams/events/(?<slug>[^/]+)/?$',
      dest: '/api/top-teams/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug',
      dynamic: true,
    },
  );
});

test('discoverEndpoints encontra index, estáticos, aninhados e dinâmicos; ignora auxiliares', async () => {
  const dir = await makeTempDir();
  try {
    const api = path.join(dir, 'api');
    for (const rel of [
      'hello.ts',
      'sync.ts',
      'events/index.ts',
      'events/[slug].ts',
      'teams/roster.ts',
      '_lib.ts',
      'events/_helpers.ts',
      'types.d.ts',
      'notes.md',
      'data.json',
    ]) {
      await writeFixtureFile(path.join(api, ...rel.split('/')), 'export default function handler() {}\n');
    }

    const registry = demoRegistry({
      api: { endpoints: { sync: { maxDuration: 300 }, hello: { maxDuration: 45 } } },
      maxDuration: 60,
    });
    const endpoints = await discoverEndpoints(dir, registry.sites[0]);

    assert.deepEqual(
      endpoints.map((endpoint) => endpoint.key),
      ['events', 'hello', 'sync', 'teams/roster', 'events/[slug]'],
    );
    assert.deepEqual(endpoints.map((endpoint) => endpoint.publicPath), [
      '/api/demo/events',
      '/api/demo/hello',
      '/api/demo/sync',
      '/api/demo/teams/roster',
      '/api/demo/events/:slug',
    ]);
    assert.deepEqual(endpoints.map((endpoint) => endpoint.functionRelDir), [
      'functions/api/demo/__router.func',
      'functions/api/demo/__router.func',
      'functions/api/demo/__router.func',
      'functions/api/demo/__router.func',
      'functions/api/demo/__router.func',
    ]);

    const byKey = Object.fromEntries(endpoints.map((endpoint) => [endpoint.key, endpoint]));
    assert.equal(byKey.hello.maxDuration, 45);
    assert.equal(byKey.sync.maxDuration, 300);
    assert.equal(byKey.events.maxDuration, 60);
    assert.equal(byKey['events/[slug]'].maxDuration, 60);
    assert.equal(byKey['events/[slug]'].isDynamic, true);
    assert.equal(byKey['events/[slug]'].routeDest, '/api/demo/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug');
    assert.equal(byKey.events.isDynamic, false);
    assert.equal(byKey['teams/roster'].publicPath, '/api/demo/teams/roster');
  } finally {
    await cleanupTempDir(dir);
  }
});

test('discoverEndpoints retorna vazio quando não há diretório api/', async () => {
  const dir = await makeTempDir();
  try {
    const registry = demoRegistry();
    const endpoints = await discoverEndpoints(dir, registry.sites[0]);
    assert.deepEqual(endpoints, []);
  } finally {
    await cleanupTempDir(dir);
  }
});

test('discoverEndpoints rejeita catch-all e parâmetros duplicados', async () => {
  const dir = await makeTempDir();
  try {
    const registry = demoRegistry();
    const site = registry.sites[0];

    await mkdir(path.join(dir, 'api', 'files'), { recursive: true });
    await writeFile(path.join(dir, 'api', 'files', '[...path].ts'), 'export default 1;\n');
    await assert.rejects(() => discoverEndpoints(dir, site), /catch-all/i);

    await cleanupTempDir(dir);
    const dir2 = await makeTempDir();
    await mkdir(path.join(dir2, 'api', '[id]'), { recursive: true });
    await writeFile(path.join(dir2, 'api', '[id]', '[id].ts'), 'export default 1;\n');
    await assert.rejects(() => discoverEndpoints(dir2, site), /repetidos/i);
    await cleanupTempDir(dir2);
  } finally {
    await cleanupTempDir(dir);
  }
});
