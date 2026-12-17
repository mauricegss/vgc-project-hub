/**
 * Verificação do output (roda ao final do build e via `npm run verify`).
 * Garante que o pacote `.vercel/output` está completo e coerente:
 * estrutura do Build Output API, rotas/funções, crons Hobby, assets,
 * prefixo de API, isolamento de storage e ausência de segredos no frontend.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathExists, listFilesRecursive, readJson, escapeRegExp, dirSize, isTextFile } from './fs.mjs';
import { routeForEndpoint } from './endpoints.mjs';
import { assertHobbyCron, HOBBY_CRON_LIMITS } from './registry.mjs';
import { findUnprefixedPublicRefs } from './assets.mjs';

const MAX_FUNCTION_BYTES = 250 * 1024 * 1024; // limite Vercel Hobby (descompactado)
const HOBBY_MAX_FUNCTIONS = 12; // limite Vercel Hobby (funções serverless por deployment)
const TEXT_SCAN_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs', '.css']);

function posixJoin(...parts) {
  return parts.filter(Boolean).join('/');
}

/**
 * Reconstrói a rota esperada de um endpoint. O relatório do build traz
 * `routeSrc`/`routeDest`; o hub-manifest.json publicado traz só `path`
 * (`/api/<slug>/...` com `:param` nos dinâmicos), então derivamos src/dest
 * com a mesma regra de `scripts/lib/endpoints.mjs` (`routeForEndpoint`).
 */
function expectedRouteForEndpoint(endpoint) {
  if (endpoint.routeSrc && endpoint.routeDest) {
    return { src: endpoint.routeSrc, dest: endpoint.routeDest };
  }
  const publicPath = endpoint.publicPath ?? endpoint.path;
  if (!publicPath) return null;
  const segments = publicPath.split('/').filter(Boolean);
  if (segments.length < 2 || segments[0] !== 'api') return null;
  const slug = segments[1];
  const rest = segments.slice(2).map((segment) =>
    segment.startsWith(':')
      ? { type: 'param', raw: `[${segment.slice(1)}]`, name: segment.slice(1) }
      : { type: 'static', raw: segment },
  );
  const route = routeForEndpoint(slug, rest);
  return { src: route.src, dest: route.dest };
}

async function readIfExists(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export async function verifyOutput({ outputDir, registry, report, log = () => {} } = {}) {
  const output = path.resolve(outputDir ?? '.vercel/output');
  const staticDir = path.join(output, 'static');
  const functionsDir = path.join(output, 'functions');
  const errors = [];
  const warnings = [];
  let checks = 0;
  const ok = (condition, message) => {
    checks += 1;
    if (!condition) errors.push(message);
    return Boolean(condition);
  };
  const fail = (message) => {
    checks += 1;
    errors.push(message);
  };

  // ------------------------------------------------------------ estrutura
  if (!ok(await pathExists(output), `diretório de output não encontrado: ${output}`)) {
    throw new Error(`[verify] ${errors.join('\n')}`);
  }
  if (!ok(await pathExists(staticDir), 'static/ ausente')) throw new Error('[verify] static/ ausente');
  if (!ok(await pathExists(functionsDir), 'functions/ ausente')) throw new Error('[verify] functions/ ausente');

  const configText = await readIfExists(path.join(output, 'config.json'));
  ok(Boolean(configText), 'config.json ausente');
  let config = null;
  if (configText) {
    try {
      config = JSON.parse(configText);
    } catch (error) {
      fail(`config.json inválido: ${error.message}`);
    }
  }
  if (config) {
    ok(config.version === 3, `config.json: version deve ser 3 (recebido ${config.version})`);
    ok(Array.isArray(config.routes) && config.routes.length > 0, 'config.json: routes ausente/vazio');
    for (const [i, route] of (config.routes ?? []).entries()) {
      if (route.src) {
        try {
          new RegExp(route.src);
        } catch (error) {
          fail(`config.json: routes[${i}].src regex inválida (${route.src}): ${error.message}`);
        }
      }
    }
  }
  const routes = config?.routes ?? [];
  const fsIndex = routes.findIndex((route) => route.handle === 'filesystem');
  ok(fsIndex !== -1, 'config.json: falta route { handle: "filesystem" }');

  const liveSites = (registry?.sites ?? []).filter((site) => site.status === 'live');
  const allSites = registry?.sites ?? [];

  // Entradas inesperadas em static/ (o Hub controla todo o conteúdo).
  if (registry) {
    const expectedTop = new Set(['index.html', '404.html', 'hub-manifest.json', '_hub', ...liveSites.map((s) => s.slug)]);
    const actualTop = (await readdir(staticDir)).sort();
    for (const entry of actualTop) {
      if (!expectedTop.has(entry)) fail(`static/: entrada inesperada "${entry}"`);
      checks += 1;
    }
    for (const entry of expectedTop) {
      ok(await pathExists(path.join(staticDir, entry)), `static/: falta "${entry}"`);
    }
  }

  // -------------------------------------------------------------- landing
  const landing = await readIfExists(path.join(staticDir, 'index.html'));
  ok(Boolean(landing), 'static/index.html ausente');
  if (landing) {
    ok(landing.includes('/_hub/styles.css'), 'landing: não referencia /_hub/styles.css');
    ok(landing.includes('/_hub/landing.js'), 'landing: não referencia /_hub/landing.js');
    ok(landing.includes('href="/_hub/favicon.svg"') || landing.includes('href="/_hub/favicon.svg"'), 'landing: favicon do Hub ausente');
    for (const site of allSites) {
      if (site.status === 'live') {
        ok(landing.includes(`href="/${site.slug}/"`), `landing: card do site "${site.slug}" sem link /${site.slug}/`);
      } else {
        ok(!landing.includes(`href="/${site.slug}/"`), `landing: site "${site.slug}" (soon) não deveria ter link ativo`);
      }
    }
    const hrefs = [...landing.matchAll(/(?:href|src)="(\/[^"]*)"/g)].map((m) => m[1]);
    for (const href of hrefs) {
      if (href.startsWith('//')) continue;
      const clean = href.split(/[?#]/)[0];
      let rel = clean.replace(/^\/+/, '');
      if (clean.endsWith('/')) rel = `${rel}index.html`;
      if (!rel) rel = 'index.html';
      const candidate = path.join(staticDir, ...rel.split('/'));
      if (clean.startsWith('/_hub/') || clean === '/') {
        ok(await pathExists(candidate), `landing: referência quebrada "${href}"`);
      }
    }
  }
  const notFound = await readIfExists(path.join(staticDir, '404.html'));
  ok(Boolean(notFound), 'static/404.html ausente');
  if (notFound) {
    const hrefs = [...notFound.matchAll(/(?:href|src)="(\/[^"]*)"/g)].map((m) => m[1]);
    for (const href of hrefs.filter((h) => h.startsWith('/_hub/'))) {
      const candidate = path.join(staticDir, ...href.replace(/^\/+/, '').split('/'));
      ok(await pathExists(candidate), `404.html: referência quebrada "${href}"`);
    }
  }
  for (const asset of ['_hub/styles.css', '_hub/landing.js', '_hub/favicon.svg']) {
    ok(await pathExists(path.join(staticDir, ...asset.split('/'))), `static/${asset} ausente`);
  }

  // ------------------------------------------------------------- manifesto
  const manifestText = await readIfExists(path.join(staticDir, 'hub-manifest.json'));
  ok(Boolean(manifestText), 'static/hub-manifest.json ausente');
  let manifest = null;
  if (manifestText) {
    try {
      manifest = JSON.parse(manifestText);
    } catch (error) {
      fail(`hub-manifest.json inválido: ${error.message}`);
    }
  }
  if (manifest) {
    ok(manifest.manifestVersion === 1, 'hub-manifest.json: manifestVersion deve ser 1');
    ok(Boolean(manifest.generatedAt), 'hub-manifest.json: generatedAt ausente');
    ok(Array.isArray(manifest.sites), 'hub-manifest.json: sites ausente');
    if (registry) {
      ok(manifest.sites?.length === allSites.length, 'hub-manifest.json: quantidade de sites diferente do registro');
      for (const site of allSites) {
        const entry = manifest.sites?.find((item) => item.slug === site.slug);
        ok(Boolean(entry), `hub-manifest.json: site "${site.slug}" ausente`);
        if (!entry) continue;
        ok(entry.status === site.status, `hub-manifest.json: status divergente para "${site.slug}"`);
        if (site.status === 'live') {
          ok(Boolean(entry.commit), `hub-manifest.json: commit ausente para "${site.slug}"`);
          ok(entry.repo === site.repo, `hub-manifest.json: repo divergente para "${site.slug}"`);
          ok(Array.isArray(entry.endpoints), `hub-manifest.json: endpoints ausente para "${site.slug}"`);
        }
      }
    }
  }

  // --------------------------------------------------------- funções/rotas
  const apiRoutes = routes.filter((route) => route.dest && route.dest.startsWith('/api/'));
  ok(apiRoutes.length > 0, 'config.json: nenhuma rota de API gerada');
  const referencedFuncDirs = new Set();
  for (const route of apiRoutes) {
    checks += 1;
    const destPath = route.dest.split('?')[0];
    const funcDir = path.join(functionsDir, ...destPath.replace(/^\/+/, '').split('/')) + '.func';
    referencedFuncDirs.add(funcDir);
    if (!(await pathExists(funcDir))) {
      fail(`rota de API ${route.src} aponta para função inexistente: ${path.relative(output, funcDir)}`);
      continue;
    }
    const vcText = await readIfExists(path.join(funcDir, '.vc-config.json'));
    if (!vcText) {
      fail(`função sem .vc-config.json: ${path.relative(output, funcDir)}`);
      continue;
    }
    let vc;
    try {
      vc = JSON.parse(vcText);
    } catch (error) {
      fail(`.vc-config.json inválido em ${path.relative(output, funcDir)}: ${error.message}`);
      continue;
    }
    ok(/^nodejs\d+\.x$/.test(vc.runtime ?? ''), `${path.relative(output, funcDir)}: runtime inválido (${vc.runtime})`);
    ok(vc.launcherType === 'Nodejs', `${path.relative(output, funcDir)}: launcherType deve ser Nodejs`);
    ok(vc.shouldAddHelpers === true, `${path.relative(output, funcDir)}: shouldAddHelpers deve ser true`);
    ok(Number.isInteger(vc.maxDuration) && vc.maxDuration > 0 && vc.maxDuration <= 300, `${path.relative(output, funcDir)}: maxDuration inválido (${vc.maxDuration})`);
    const handlerFile = path.join(funcDir, vc.handler ?? 'index.mjs');
    if (!ok(await pathExists(handlerFile), `${path.relative(output, funcDir)}: handler "${vc.handler}" ausente`)) continue;
    const handlerText = await readIfExists(handlerFile);
    ok(Boolean(handlerText && handlerText.includes('VGC Project Hub') && handlerText.includes('process.env[source]')), `${path.relative(output, funcDir)}: banner de isolamento de ambiente ausente no bundle`);
    const size = await dirSize(funcDir);
    ok(size <= MAX_FUNCTION_BYTES, `${path.relative(output, funcDir)}: ${(size / 1024 / 1024).toFixed(1)} MB excede 250 MB do Hobby`);
  }

  // Nenhuma função órfã (sem rota) e todo .func tem configuração.
  const functionFiles = await listFilesRecursive(functionsDir);
  const funcDirsOnDisk = new Set();
  for (const rel of functionFiles) {
    if (path.posix.basename(rel) === '.vc-config.json') {
      const dirRel = path.posix.dirname(rel);
      funcDirsOnDisk.add(path.join(functionsDir, ...dirRel.split('/')));
    }
  }
  for (const dir of funcDirsOnDisk) {
    ok(referencedFuncDirs.has(dir), `função sem rota em config.json: ${path.relative(output, dir)}`);
  }
  ok(referencedFuncDirs.size === funcDirsOnDisk.size, `quantidade de funções referenciadas (${referencedFuncDirs.size}) difere das geradas (${funcDirsOnDisk.size})`);
  ok(
    funcDirsOnDisk.size <= HOBBY_MAX_FUNCTIONS,
    `functions/: ${funcDirsOnDisk.size} funções excedem o limite Hobby (${HOBBY_MAX_FUNCTIONS} por deployment)`,
  );

  // ------------------------------------------------------- endpoints/rotas
  const endpointPathsBySlug = new Map();
  if (manifest?.sites) {
    for (const site of manifest.sites) {
      if (site.status !== 'live') continue;
      endpointPathsBySlug.set(site.slug, site.endpoints ?? []);
    }
  }
  for (const site of liveSites) {
    const endpoints = report?.endpointsBySlug?.[site.slug] ?? endpointPathsBySlug.get(site.slug) ?? [];
    for (const endpoint of endpoints) {
      const publicPath = endpoint.publicPath ?? endpoint.path;
      checks += 1;
      const expected = expectedRouteForEndpoint(endpoint);
      const route = expected
        ? routes.find((r) => r.src === expected.src && r.dest === expected.dest)
        : routes.find((r) => r.dest && (r.dest === endpoint.routeDest || r.src === endpoint.routeSrc));
      ok(Boolean(route), `${site.slug}: rota do endpoint "${publicPath}" ausente em config.json`);
      const manifestEntry = manifest?.sites?.find((s) => s.slug === site.slug)?.endpoints?.find((e) => e.path === publicPath || e.key === endpoint.key);
      ok(Boolean(manifestEntry), `${site.slug}: endpoint "${publicPath}" ausente do hub-manifest.json`);
    }
  }

  // Redirect /slug -> /slug/ e fallback SPA por site.
  for (const site of liveSites) {
    const redirect = routes.find((r) => r.src === `^/${escapeRegExp(site.slug)}$`);
    ok(Boolean(redirect && redirect.status === 308 && redirect.headers?.Location === `/${site.slug}/`), `${site.slug}: redirect /${site.slug} -> /${site.slug}/ ausente`);
    const spa = routes.find((r) => r.dest === `/${site.slug}/index.html` && r.src);
    if (ok(Boolean(spa), `${site.slug}: fallback SPA ausente`)) {
      let regexOk = false;
      try {
        regexOk = new RegExp(spa.src).test(`/${site.slug}/eventos/2027-stuttgart/1`);
      } catch {
        regexOk = false;
      }
      ok(regexOk, `${site.slug}: regex do fallback SPA não casa com deep links`);
      const spaIndex = routes.indexOf(spa);
      ok(fsIndex === -1 || spaIndex > fsIndex, `${site.slug}: fallback SPA deve vir depois de handle: filesystem`);
    }
    for (const legacy of site.legacyPaths ?? []) {
      ok(routes.some((r) => r.src === legacy.from && r.dest === legacy.to), `${site.slug}: rota legada ausente (${legacy.from})`);
    }
    const indexFile = path.join(staticDir, site.slug, 'index.html');
    ok(await pathExists(indexFile), `static/${site.slug}/index.html ausente`);
  }

  // 404 catch-all depois do filesystem.
  const catchAll = routes.find((r) => r.dest === '/404.html' && r.status === 404);
  ok(Boolean(catchAll), 'config.json: rota 404 catch-all ausente');
  if (catchAll) ok(routes.indexOf(catchAll) > fsIndex, 'config.json: catch-all 404 deve vir depois de handle: filesystem');
  ok(!routes.some((r) => r.src && r.src.includes('/api/') && r.status === 308), 'config.json: rota de API não deve ser redirect');

  // todas as rotas de API devem estar antes do filesystem
  if (fsIndex !== -1) {
    for (const route of apiRoutes) {
      ok(routes.indexOf(route) < fsIndex, `config.json: rota de API ${route.src} deve vir antes de handle: filesystem`);
    }
  }

  // --------------------------------------------------------------- crons
  const crons = config?.crons ?? [];
  ok(crons.length <= HOBBY_CRON_LIMITS.maxCrons, `config.json: ${crons.length} crons excedem o limite Hobby (${HOBBY_CRON_LIMITS.maxCrons})`);
  const knownApiPaths = new Set();
  for (const endpoints of endpointPathsBySlug.values()) {
    for (const endpoint of endpoints) knownApiPaths.add(endpoint.path ?? endpoint.publicPath);
  }
  if (registry) {
    const expectedCrons = registry.sites.flatMap((site) => site.crons ?? []);
    ok(crons.length === expectedCrons.length, `config.json: quantidade de crons (${crons.length}) difere do registro (${expectedCrons.length})`);
  }
  for (const cron of crons) {
    checks += 1;
    try {
      assertHobbyCron(cron.schedule);
    } catch (error) {
      fail(`config.json: cron inválido (${cron.path}): ${error.message}`);
    }
    ok(knownApiPaths.size === 0 || knownApiPaths.has(cron.path), `config.json: cron aponta para endpoint desconhecido: ${cron.path}`);
  }
  if (registry) {
    for (const site of registry.sites) {
      for (const cron of site.crons ?? []) {
        ok(crons.some((c) => c.path === cron.path && c.schedule === cron.schedule), `${site.slug}: cron ${cron.path} (${cron.schedule}) ausente em config.json`);
      }
    }
  }

  // --------------------------------------------- assets e código do site
  const textFilesIn = async (root) =>
    (await listFilesRecursive(root)).filter((rel) => TEXT_SCAN_EXTENSIONS.has(path.extname(rel).toLowerCase()));

  for (const site of liveSites) {
    const siteStatic = path.join(staticDir, site.slug);
    if (!ok(await pathExists(siteStatic), `static/${site.slug}/ ausente`)) continue;

    // index.html não pode referenciar asset local inexistente.
    const indexText = await readIfExists(path.join(siteStatic, 'index.html'));
    if (indexText) {
      // Deep links SPA em <a href> são rotas, não arquivos; a checagem cobre
      // apenas referências de assets (script/link/img/etc.) do index.html.
      for (const tag of indexText.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
        const tagName = tag[1].toLowerCase();
        const attrs = tag[2];
        const refs = [];
        for (const attr of attrs.matchAll(/\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
          const attrName = attr[1].toLowerCase();
          const value = attr[2] ?? attr[3] ?? '';
          if (attrName === 'href' && ['a', 'area', 'form'].includes(tagName)) continue;
          refs.push(value);
        }
        for (const ref of refs) {
          if (!ref.startsWith('/')) continue;
          if (ref.startsWith('//')) continue;
          if (!ref.startsWith(`/${site.slug}/`) && ref !== `/${site.slug}`) continue;
          const clean = ref.split(/[?#]/)[0];
          let rel = clean.replace(/^\/+/, '');
          if (clean.endsWith('/')) rel = `${rel}index.html`;
          const candidate = path.join(staticDir, ...rel.split('/'));
          ok(await pathExists(candidate), `${site.slug}: index.html referencia asset inexistente "${ref}"`);
        }
      }
    }

    const files = await textFilesIn(siteStatic);
    const builtReport = report?.builtSites?.find((item) => item.slug === site.slug);
    const siteEndpoints = report?.endpointsBySlug?.[site.slug] ?? endpointPathsBySlug.get(site.slug) ?? [];

    for (const rel of files) {
      const full = path.join(siteStatic, ...rel.split('/'));
      const text = await readFile(full, 'utf8');
      const where = `static/${site.slug}/${rel}`;

      // Nenhuma chamada /api/ sem prefixo (ou com prefixo de outro app).
      if (['.js', '.mjs', '.html'].includes(path.extname(rel).toLowerCase())) {
        for (const call of text.matchAll(/(['"`])\/api\/([^'"`\n]*)/g)) {
          const rest = call[2];
          if (!rest.startsWith(`${site.slug}/`)) {
            fail(`${where}: chamada de API sem prefixo do site ("/api/${rest.slice(0, 60)}")`);
          } else {
            checks += 1;
            // Cada endpoint chamado pelo frontend deve existir.
            const refPath = rest.split(/[?#'"`$]/)[0].replace(/\/+$/, '');
            if (refPath) {
              const fullPath = `/api/${refPath}`;
              const valid = siteEndpoints.some((endpoint) => {
                const endpointPath = endpoint.publicPath ?? endpoint.path;
                if (!endpointPath) return true;
                if (!endpointPath.includes(':')) return fullPath === endpointPath;
                const prefix = endpointPath.slice(0, endpointPath.indexOf(':'));
                // URLs montadas por template (`/api/x/frames/${name}`) chegam
                // aqui cortadas em `$`: o caminho termina na barra antes do
                // parâmetro (`/api/x/frames`), que também é válido.
                return fullPath.startsWith(prefix) || `${fullPath}/` === prefix;
              });
              ok(valid || siteEndpoints.length === 0, `${where}: frontend chama endpoint inexistente "${fullPath}"`);
            }
          }
        }
      }

      // URLs de public/ devem estar prefixadas.
      if (builtReport?.publicFiles?.length) {
        const missing = findUnprefixedPublicRefs(text, builtReport.publicFiles);
        for (const file of missing) fail(`${where}: referência a public/${file} sem prefixo /${site.slug}/`);
      }

      // Chaves de storage devem estar no namespace do site.
      if (builtReport?.codemod?.storageKeys?.length) {
        for (const key of builtReport.codemod.storageKeys) {
          const unprefixed = new RegExp(`(['"\`])${escapeRegExp(key)}\\1`);
          if (unprefixed.test(text)) fail(`${where}: chave de storage "${key}" sem prefixo "${site.slug}:"`);
        }
      }

      // Nomes de variáveis de ambiente de servidor não devem aparecer no frontend.
      if (['.js', '.mjs', '.html', '.css'].includes(path.extname(rel).toLowerCase())) {
        for (const name of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'CRON_SECRET', 'SEED_SECRET']) {
          if (new RegExp(`\\b${name}\\b`).test(text)) {
            fail(`${where}: nome de variável de servidor "${name}" exposto no frontend`);
          }
        }
      }
    }
  }

  // Nomes de segredos também não podem vazar no HTML/CSS/JS do Hub.
  for (const rel of await textFilesIn(staticDir)) {
    if (rel.startsWith('_hub/') || rel === 'index.html' || rel === '404.html') {
      const text = await readFile(path.join(staticDir, ...rel.split('/')), 'utf8');
      for (const name of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'CRON_SECRET', 'SEED_SECRET']) {
        if (new RegExp(`\\b${name}\\b`).test(text)) fail(`static/${rel}: nome de variável de servidor "${name}" exposto no Hub`);
      }
    }
  }

  // Commits do relatório precisam bater com o manifesto.
  if (report?.builtSites && manifest) {
    for (const built of report.builtSites) {
      const entry = manifest.sites?.find((s) => s.slug === built.slug);
      if (entry) ok(entry.commit === built.commit, `hub-manifest.json: commit divergente para "${built.slug}"`);
    }
  }

  if (warnings.length) for (const warning of warnings) log(`[verify] aviso: ${warning}`);
  if (errors.length > 0) {
    throw new Error(`[verify] ${errors.length} problema(s) encontrado(s):\n - ${errors.join('\n - ')}`);
  }
  log(`[verify] OK — ${checks} verificações concluídas`);
  return { checks, warnings };
}
