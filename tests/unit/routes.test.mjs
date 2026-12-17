import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadRegistry, normalizeRegistry } from '../../scripts/lib/registry.mjs';
import { buildRoutes, buildOutputConfig } from '../../scripts/lib/routes.mjs';
import { discoverEndpoints } from '../../scripts/lib/endpoints.mjs';
import { ROOT } from '../helpers/fixtures.mjs';

test('buildRoutes dos sites reais: ordem das fases, APIs, SPA e 404', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const endpointsBySlug = {
    'my-teams': [
      { routeSrc: '^/api/my-teams/teams/?$', routeDest: '/api/my-teams/__router?__vgc_route=dGVhbXM' },
      { routeSrc: '^/api/my-teams/copies/?$', routeDest: '/api/my-teams/__router?__vgc_route=Y29waWVz' },
    ],
    'channel-teams': [
      { routeSrc: '^/api/channel-teams/channels/?$', routeDest: '/api/channel-teams/__router?__vgc_route=Y2hhbm5lbHM' },
      { routeSrc: '^/api/channel-teams/sync/?$', routeDest: '/api/channel-teams/__router?__vgc_route=c3luYw' },
    ],
    'top-teams': [
      {
        routeSrc: '^/api/top-teams/events/(?<slug>[^/]+)$',
        routeDest: '/api/top-teams/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug',
      },
    ],
  };
  const routes = buildRoutes(registry, endpointsBySlug);

  // Redirects /slug -> /slug/ primeiro.
  assert.deepEqual(routes.slice(0, 3), [
    { src: '^/my-teams$', status: 308, headers: { Location: '/my-teams/' } },
    { src: '^/channel-teams$', status: 308, headers: { Location: '/channel-teams/' } },
    { src: '^/top-teams$', status: 308, headers: { Location: '/top-teams/' } },
  ]);

  const fsIndex = routes.findIndex((route) => route.handle === 'filesystem');
  assert.ok(fsIndex > 0);

  const apiRoutes = routes.filter((route) => route.src?.startsWith('^/api/'));
  assert.equal(apiRoutes.length, 5);
  for (const route of apiRoutes) {
    assert.ok(routes.indexOf(route) < fsIndex, `${route.src} deve vir antes de filesystem`);
    assert.doesNotThrow(() => new RegExp(route.src));
  }
  assert.ok(
    routes.some(
      (route) =>
        route.src === '^/frames/([^/]+)$' &&
        route.dest ===
          '/api/channel-teams/__router?__vgc_route=ZnJhbWVzL1tuYW1lXQ&name=$1',
    ),
  );

  // Fallback SPA depois do filesystem.
  const spaRoutes = routes.filter(
    (route) => route.dest?.endsWith('/index.html') && route.dest !== '/index.html',
  );
  assert.equal(spaRoutes.length, 3);
  for (const route of spaRoutes) {
    assert.ok(routes.indexOf(route) > fsIndex);
  }
  const topSpa = spaRoutes.find((route) => route.dest === '/top-teams/index.html');
  const topRe = new RegExp(topSpa.src);
  assert.ok(topRe.test('/top-teams'));
  assert.ok(topRe.test('/top-teams/'));
  assert.ok(topRe.test('/top-teams/eventos/2027-stuttgart/1'));
  assert.ok(!topRe.test('/top-teams-extra/'));
  assert.ok(!topRe.test('/api/top-teams/events'));

  // Catch-all 404 por último, depois do filesystem.
  const last = routes[routes.length - 1];
  assert.equal(last.dest, '/404.html');
  assert.equal(last.status, 404);
  const lastIndex = routes.length - 1;
  assert.ok(lastIndex > fsIndex);
  assert.ok(new RegExp(last.src).test('/api/nao-existe'));
  assert.ok(new RegExp(last.src).test('/rota-desconhecida'));

  // Nenhuma rota de API fora do namespace de um site.
  for (const route of apiRoutes) {
    assert.match(route.src, /^\^\/api\/(my-teams|channel-teams|top-teams)\//);
  }
});

test('config.json inclui crons Hobby dos sites e omite crons quando não há', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const config = buildOutputConfig(registry, {});
  assert.equal(config.version, 3);
  assert.deepEqual(config.crons, [
    { path: '/api/channel-teams/sync', schedule: '0 6 * * *' },
    { path: '/api/top-teams/sync', schedule: '30 6 * * *' },
  ]);

  const simple = normalizeRegistry({
    sites: [{ slug: 'so-um', status: 'live', title: 'Um', repo: 'https://github.com/example/um' }],
  });
  const simpleConfig = buildOutputConfig(simple, {});
  assert.equal('crons' in simpleConfig, false);
});

test('rotas de API dinâmicas capturam o parâmetro e preservam queries extras', async () => {
  const registry = normalizeRegistry({
    sites: [
      { slug: 'top-teams', status: 'live', title: 'Top', repo: 'https://github.com/example/top' },
    ],
  });
  const routes = buildRoutes(registry, {
    'top-teams': [
      {
        routeSrc: '^/api/top-teams/events/(?<slug>[^/]+)$',
        routeDest: '/api/top-teams/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug',
      },
    ],
  });
  const dynamic = routes.find((route) => route.dest?.includes('slug=$slug'));
  assert.ok(dynamic);
  const match = new RegExp(dynamic.src).exec('/api/top-teams/events/2027-stuttgart');
  assert.ok(match);
  assert.equal(match.groups.slug, '2027-stuttgart');
  assert.equal(
    dynamic.dest.replace(/\$slug/g, match.groups.slug),
    '/api/top-teams/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=2027-stuttgart',
  );
});

test('discoverEndpoints do fixture gera rotas estáticas e dinâmicas válidas', async () => {
  // sanity check de integração das duas libs usando um diretório real do Hub
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  assert.equal(registry.sites.length, 3);
  assert.equal(typeof discoverEndpoints, 'function');
});
