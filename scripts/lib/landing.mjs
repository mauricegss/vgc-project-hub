/**
 * Landing page do Hub, página 404 e manifesto público (`/hub-manifest.json`).
 * A landing é HTML/CSS/JS estático, gerado a partir do registro, sem
 * dependências externas e sem alterar o design de cada app.
 */
import { readFile, cp } from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, escapeHtml, writeJson, writeText } from './fs.mjs';

const ICON_SVG = {
  shield:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3Zm0 5.2 3.2 2.4-1.2 3.8L12 15.2l-2-1.8-1.2-3.8L12 7.2Z" fill="currentColor"/></svg>',
  feed:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 4v2h8V8H8Zm0 4v2h5v-2H8Z" fill="currentColor"/></svg>',
  trophy:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v2h3v3c0 2.2-1.6 4-3.7 4.4A5 5 0 0 1 13 15.2V18h3v2H8v-2h3v-2.8a5 5 0 0 1-3.3-2.8C5.6 12 4 10.2 4 8V5h3V3Zm0 4H6v1c0 1 .5 1.8 1.2 2.2A7 7 0 0 1 7 9V7Zm10 0v2c0 .4 0 .8-.2 1.2C17.5 9.8 18 9 18 8V7h-1Z" fill="currentColor"/></svg>',
  spark:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l2.2 7.8L22 12l-7.8 2.2L12 22l-2.2-7.8L2 12l7.8-2.2L12 2Z" fill="currentColor"/></svg>',
  bolt:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z" fill="currentColor"/></svg>',
  cube:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 2.3L6.2 7.5 12 10.7l5.8-3.2L12 4.3ZM5 9.1v6.7l6 3.3v-6.7L5 9.1Zm14 0-6 3.3v6.7l6-3.3V9.1Z" fill="currentColor"/></svg>',
};

const POKEBALL_SVG =
  '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29" fill="currentColor" opacity=".14"/><path d="M3 32h58" stroke="currentColor" stroke-width="4"/><circle cx="32" cy="32" r="18" fill="var(--bg, #0b1020)" stroke="currentColor" stroke-width="4"/><circle cx="32" cy="32" r="8" fill="currentColor"/></svg>';

function renderCard(site, index) {
  const accent = escapeHtml(site.accent);
  const title = escapeHtml(site.title);
  const tagline = escapeHtml(site.tagline);
  const description = escapeHtml(site.description);
  const tags = (site.tags ?? []).map((tag) => `<li>${escapeHtml(tag)}</li>`).join('');
  const icon = ICON_SVG[site.icon] ?? ICON_SVG.spark;

  if (site.status === 'soon') {
    return `
      <article class="card card--soon" style="--accent: ${accent}; --i: ${index}" aria-label="${title} (em breve)">
        <div class="card__top">
          <span class="card__icon">${icon}</span>
          <span class="badge badge--soon">Em breve</span>
        </div>
        <h2 class="card__title">${title}</h2>
        <p class="card__tagline">${tagline || 'Novidade a caminho'}</p>
        <p class="card__desc">${description}</p>
        <span class="card__cta card__cta--disabled">Em breve</span>
      </article>`;
  }

  return `
      <a class="card" href="/${escapeHtml(site.slug)}/" style="--accent: ${accent}; --i: ${index}" aria-label="Abrir ${title}">
        <div class="card__top">
          <span class="card__icon">${icon}</span>
          <span class="badge">Disponível</span>
        </div>
        <h2 class="card__title">${title}</h2>
        <p class="card__tagline">${tagline}</p>
        <p class="card__desc">${description}</p>
        <ul class="card__tags" aria-label="Tecnologias">${tags}</ul>
        <span class="card__cta">Abrir ferramenta <span class="arrow" aria-hidden="true">→</span></span>
      </a>`;
}

function fillTemplate(template, values) {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.replaceAll(`{{${key}}}`, value);
  }
  return out;
}

export function buildManifest({ hub, registry, builtSites, generatedAt }) {
  const builtBySlug = new Map(builtSites.map((site) => [site.slug, site]));
  const sites = registry.sites.map((site) => {
    const base = {
      slug: site.slug,
      status: site.status,
      title: site.title,
      tagline: site.tagline,
      description: site.description,
      tags: site.tags ?? [],
      accent: site.accent,
      icon: site.icon,
      publicPath: site.publicPath,
    };
    if (site.status !== 'live') return base;

    const built = builtBySlug.get(site.slug);
    const env = built?.env ?? { provide: [], share: [], remove: [] };
    return {
      ...base,
      repo: site.repo,
      repoSlug: site.repoSlug,
      branch: site.branch,
      commit: built?.commit ?? null,
      builtAt: built?.builtAt ?? generatedAt,
      apiBase: site.apiBase,
      envPrefix: site.envPrefix,
      env: {
        provide: env.provide.map((entry) => ({ name: entry.name, envVar: entry.envVar })),
        share: env.share,
      },
      endpoints: (built?.endpoints ?? []).map((endpoint) => ({
        key: endpoint.key,
        path: endpoint.publicPath,
        dynamic: endpoint.isDynamic,
        params: endpoint.params,
        maxDuration: endpoint.maxDuration,
      })),
      crons: site.crons ?? [],
    };
  });

  return {
    manifestVersion: 1,
    hub: {
      name: hub.name,
      version: hub.version,
      tagline: hub.tagline,
      description: hub.description,
    },
    generatedAt,
    sites,
  };
}

export async function generateHubStatic({
  hubDir,
  outputDir,
  registry,
  builtSites,
  generatedAt,
  log = () => {},
}) {
  const staticDir = path.join(outputDir, 'static');
  await ensureDir(staticDir);

  // Copia assets da landing (CSS, JS, favicon) para /_hub/.
  const assetsSrc = path.join(hubDir, 'assets');
  const assetsDest = path.join(staticDir, '_hub');
  await ensureDir(assetsDest);
  await cp(assetsSrc, assetsDest, { recursive: true, force: true });

  const hub = registry.hub;
  const cards = registry.sites.map((site, index) => renderCard(site, index)).join('\n');
  const liveCount = registry.sites.filter((site) => site.status === 'live').length;
  const siteWord = liveCount === 1 ? 'ferramenta' : 'ferramentas';
  const year = new Date(generatedAt).getFullYear();

  const indexTemplate = await readFile(path.join(hubDir, 'index.html'), 'utf8');
  const indexHtml = fillTemplate(indexTemplate, {
    HUB_NAME: escapeHtml(hub.name),
    HUB_TAGLINE: escapeHtml(hub.tagline),
    HUB_DESCRIPTION: escapeHtml(hub.description),
    CARDS: cards,
    YEAR: String(year),
    VERSION: escapeHtml(hub.version),
    SITE_COUNT: `${liveCount} ${siteWord}`,
    POKEBALL: POKEBALL_SVG,
  });
  await writeText(path.join(staticDir, 'index.html'), indexHtml);

  const notFoundTemplate = await readFile(path.join(hubDir, '404.html'), 'utf8');
  const notFoundHtml = fillTemplate(notFoundTemplate, {
    HUB_NAME: escapeHtml(hub.name),
    YEAR: String(year),
    VERSION: escapeHtml(hub.version),
    POKEBALL: POKEBALL_SVG,
  });
  await writeText(path.join(staticDir, '404.html'), notFoundHtml);

  const manifest = buildManifest({ hub, registry, builtSites, generatedAt });
  await writeJson(path.join(staticDir, 'hub-manifest.json'), manifest);
  log(`[hub] landing, 404 e hub-manifest.json gerados (${liveCount} site(s) ativo(s))`);
  return manifest;
}
