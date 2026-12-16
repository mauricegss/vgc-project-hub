/**
 * Rotas do Build Output API (.vercel/output/config.json).
 *
 * Fases (mesma semântica da Vercel):
 *   1. rotas antes de `handle: filesystem`: redirects, APIs e caminhos legados;
 *   2. filesystem: arquivos estáticos e funções no caminho exato;
 *   3. rotas depois de `handle: filesystem`: fallback SPA por site e 404.
 */
import { escapeRegExp } from './fs.mjs';

export function buildRoutes(registry, endpointsBySlug = {}) {
  const live = registry.sites.filter((site) => site.status === 'live');
  const routes = [];

  // Redireciona /slug -> /slug/ (base do Vite).
  for (const site of live) {
    routes.push({
      src: `^/${escapeRegExp(site.slug)}$`,
      status: 308,
      headers: { Location: `/${site.slug}/` },
    });
  }

  // APIs: endpoints estáticos primeiro, depois dinâmicos.
  for (const site of live) {
    const endpoints = endpointsBySlug[site.slug] ?? [];
    for (const endpoint of endpoints) {
      routes.push({ src: endpoint.routeSrc, dest: endpoint.routeDest });
    }
  }

  // Caminhos legados na raiz que o app ainda referencia (ex.: /frames/*).
  for (const site of live) {
    for (const entry of site.legacyPaths ?? []) {
      routes.push({ src: entry.from, dest: entry.to });
    }
  }

  routes.push({ handle: 'filesystem' });

  // Fallback SPA: qualquer deep link/refresh dentro do site devolve o index.html.
  for (const site of live) {
    routes.push({
      src: `^/${escapeRegExp(site.slug)}(?:/.*)?$`,
      dest: `/${site.slug}/index.html`,
    });
  }

  // 404 do Hub (inclui /api/* desconhecido) — nunca cai no index de um app.
  routes.push({
    src: '^/.*$',
    dest: '/404.html',
    status: 404,
  });

  return routes;
}

export function buildOutputConfig(registry, endpointsBySlug = {}) {
  const crons = registry.sites.flatMap((site) =>
    (site.crons ?? []).map((cron) => ({ path: cron.path, schedule: cron.schedule })),
  );
  const config = {
    version: 3,
    routes: buildRoutes(registry, endpointsBySlug),
  };
  if (crons.length > 0) config.crons = crons;
  return config;
}
