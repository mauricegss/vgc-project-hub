import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cp, readdir, readFile, rm } from 'node:fs/promises';
import { buildHub } from '../../scripts/build.mjs';
import { startEmulator } from '../../scripts/lib/emulator.mjs';
import { verifyOutput } from '../../scripts/lib/verify.mjs';
import { ROOT, createFixtureApp, makeTempDir, cleanupTempDir, writeFixtureFile } from '../helpers/fixtures.mjs';

let workDir;
let buildResult;
let outputDir;
let emulator;
let baseUrl;

const fetchJson = async (urlPath, options) => {
  const response = await fetch(`${baseUrl}${urlPath}`, options);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // resposta não-JSON
  }
  return { response, text, json };
};

before(async () => {
  workDir = await makeTempDir('vgc-hub-fixture-');
  const alphaSrc = path.join(workDir, 'sources', 'alpha');
  const betaSrc = path.join(workDir, 'sources', 'beta');
  await createFixtureApp(alphaSrc, { slug: 'alpha' });
  await createFixtureApp(betaSrc, { slug: 'beta' });

  const configPath = path.join(workDir, 'hub.config.mjs');
  const config = {
    hub: {
      name: 'VGC Project Hub',
      tagline: 'Central de ferramentas VGC',
      description: 'Fixture de integração do Hub.',
      version: '1.0.0',
    },
    sites: [
      {
        slug: 'alpha',
        status: 'live',
        title: 'Alpha App',
        tagline: 'Time alpha',
        description: 'Primeiro app fixture',
        tags: ['Vite', 'Redis'],
        accent: '#6b8cff',
        icon: 'shield',
        repo: 'https://github.com/example/alpha',
        env: {
          provide: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
          share: ['CRON_SECRET'],
          isolate: ['SEED_SECRET'],
        },
        api: { endpoints: { hello: { maxDuration: 45 } } },
        crons: [{ path: '/api/alpha/hello', schedule: '0 5 * * *' }],
      },
      {
        slug: 'beta',
        status: 'live',
        title: 'Beta App',
        tagline: 'Time beta',
        description: 'Segundo app fixture',
        tags: ['Vite'],
        accent: '#2dd4bf',
        icon: 'trophy',
        repo: 'https://github.com/example/beta',
        env: {
          provide: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
          share: ['CRON_SECRET'],
          isolate: ['SEED_SECRET'],
        },
        crons: [{ path: '/api/beta/hello', schedule: '0 6 * * *' }],
      },
      { slug: 'gamma', status: 'soon', title: 'Gamma', tagline: 'Em breve', accent: '#f59e0b', icon: 'spark' },
    ],
  };
  await writeFixtureFile(configPath, `export default ${JSON.stringify(config, null, 2)};\n`);

  outputDir = path.join(workDir, 'output');
  const env = {
    ...process.env,
    HUB_SOURCE_ALPHA: alphaSrc,
    HUB_SOURCE_BETA: betaSrc,
    HUB_BUILD_TIME: '2026-12-16T06:00:00.000Z',
  };
  buildResult = await buildHub({
    rootDir: workDir,
    configPath,
    outputDir,
    vendorDir: path.join(workDir, 'vendor'),
    hubDir: path.join(ROOT, 'hub'),
    env,
    log: () => {},
  });

  emulator = await startEmulator({
    outputDir,
    env: {
      ALPHA_UPSTASH_REDIS_REST_URL: 'https://alpha.example',
      ALPHA_UPSTASH_REDIS_REST_TOKEN: 'alpha-token',
      BETA_UPSTASH_REDIS_REST_URL: 'https://beta.example',
      BETA_UPSTASH_REDIS_REST_TOKEN: 'beta-token',
      // valores "vazados" que devem ser removidos pelo banner
      UPSTASH_REDIS_REST_URL: 'https://stale.example',
      UPSTASH_REDIS_REST_TOKEN: 'stale-token',
      KV_REST_API_URL: 'https://kv-stale.example',
      KV_REST_API_TOKEN: 'kv-stale-token',
      SEED_SECRET: 'seed-stale',
      CRON_SECRET: 'shared-secret',
      UNRELATED_VALUE: 'mantido',
    },
    log: () => {},
  });
  baseUrl = emulator.url;
});

after(async () => {
  if (emulator) await emulator.close();
  if (workDir) await cleanupTempDir(workDir);
});

test('build gera config.json v3 com rotas de API, redirects, SPA, 404 e crons', async () => {
  assert.equal(buildResult.registry.sites.length, 3);
  assert.deepEqual(
    buildResult.builtSites.map((site) => site.slug),
    ['alpha', 'beta'],
  );
  assert.equal(buildResult.manifest.sites.length, 3);
  const gamma = buildResult.manifest.sites.find((site) => site.slug === 'gamma');
  assert.equal(gamma.status, 'soon');
  assert.equal(gamma.commit, undefined);

  const config = JSON.parse(await readFile(path.join(outputDir, 'config.json'), 'utf8'));
  assert.equal(config.version, 3);
  assert.deepEqual(config.crons, [
    { path: '/api/alpha/hello', schedule: '0 5 * * *' },
    { path: '/api/beta/hello', schedule: '0 6 * * *' },
  ]);

  const apiRoutes = config.routes.filter((route) => route.dest?.startsWith('/api/'));
  assert.deepEqual(
    apiRoutes.map((route) => [route.src, route.dest]).sort(),
    [
      ['^/api/alpha/events/(?<slug>[^/]+)/?$', '/api/alpha/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug'],
      ['^/api/alpha/hello/?$', '/api/alpha/__router?__vgc_route=aGVsbG8'],
      ['^/api/alpha/items/?$', '/api/alpha/__router?__vgc_route=aXRlbXM'],
      ['^/api/beta/events/(?<slug>[^/]+)/?$', '/api/beta/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug'],
      ['^/api/beta/hello/?$', '/api/beta/__router?__vgc_route=aGVsbG8'],
      ['^/api/beta/items/?$', '/api/beta/__router?__vgc_route=aXRlbXM'],
    ].sort(),
  );

  const fsIndex = config.routes.findIndex((route) => route.handle === 'filesystem');
  assert.ok(fsIndex > 0);
  for (const route of apiRoutes) {
    assert.ok(config.routes.indexOf(route) < fsIndex);
  }
  const notFound = config.routes.at(-1);
  assert.equal(notFound.dest, '/404.html');
  assert.equal(notFound.status, 404);

  // Funções: uma por app (roteador único), com maxDuration = maior dos endpoints.
  const alphaVc = JSON.parse(
    await readFile(
      path.join(outputDir, 'functions', 'api', 'alpha', '__router.func', '.vc-config.json'),
      'utf8',
    ),
  );
  assert.equal(alphaVc.runtime, 'nodejs22.x');
  assert.equal(alphaVc.handler, 'index.mjs');
  assert.equal(alphaVc.shouldAddHelpers, true);
  assert.equal(alphaVc.maxDuration, 60); // hello=45, demais=60
  const betaVc = JSON.parse(
    await readFile(
      path.join(outputDir, 'functions', 'api', 'beta', '__router.func', '.vc-config.json'),
      'utf8',
    ),
  );
  assert.equal(betaVc.maxDuration, 60);
  // Manifest preserva o maxDuration declarado de cada endpoint.
  const alphaManifest = buildResult.manifest.sites.find((site) => site.slug === 'alpha');
  assert.equal(
    alphaManifest.endpoints.find((endpoint) => endpoint.key === 'hello')?.maxDuration,
    45,
  );
  // Somente os 2 roteadores (um por app live) foram gerados — bem abaixo do limite Hobby.
  const funcDirs = await readdir(path.join(outputDir, 'functions', 'api'));
  assert.deepEqual(funcDirs.sort(), ['alpha', 'beta']);
  assert.ok(funcDirs.length <= 12);
});

test('output estático: codemod, assets de public/, landing, 404 e manifesto', async () => {
  const staticDir = path.join(outputDir, 'static');

  const landing = await readFile(path.join(staticDir, 'index.html'), 'utf8');
  assert.ok(landing.includes('href="/alpha/"'));
  assert.ok(landing.includes('href="/beta/"'));
  assert.ok(!landing.includes('href="/gamma/"'));
  assert.ok(landing.includes('Em breve'));
  assert.ok(landing.includes('/_hub/styles.css'));

  const manifest = JSON.parse(await readFile(path.join(staticDir, 'hub-manifest.json'), 'utf8'));
  assert.equal(manifest.sites.length, 3);
  const alpha = manifest.sites.find((site) => site.slug === 'alpha');
  assert.equal(alpha.commit, 'local');
  assert.equal(alpha.builtAt, '2026-12-16T06:00:00.000Z');
  assert.equal(manifest.generatedAt, '2026-12-16T06:00:00.000Z');

  for (const slug of ['alpha', 'beta']) {
    const html = await readFile(path.join(staticDir, slug, 'index.html'), 'utf8');
    assert.ok(html.includes(`src="/${slug}/assets/app.js"`));
    assert.ok(html.includes(`content="/${slug}/social-card.svg"`));
    assert.ok(html.includes(`href="/${slug}/favicon.svg"`));
    assert.ok(html.includes(`src="/${slug}/logo.svg"`));
    assert.ok(!html.includes('content="/social-card.svg"'));

    const js = await readFile(path.join(staticDir, slug, 'assets', 'app.js'), 'utf8');
    assert.ok(js.includes(`/api/${slug}/items?id=`));
    assert.ok(js.includes(`fetch('/api/${slug}/hello')`));
    assert.ok(js.includes("fetch('https://example.com/api/not-rewritten')"));
    assert.ok(js.includes(`localStorage.getItem('${slug}:vgc_selected_combo_teams')`));
    assert.ok(js.includes(`sessionStorage['${slug}:vgc_session']`));
    assert.ok(!/["'`]\/api\/hello/.test(js), 'não deve restar chamada de API sem prefixo');

    assert.ok(
      await readFile(path.join(staticDir, slug, 'social-card.svg'), 'utf8'),
    );
  }
});

test('landing e 404 são servidos pelo emulador com rotas corretas', async () => {
  const root = await fetch(`${baseUrl}/`);
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/);
  const rootHtml = await root.text();
  assert.ok(rootHtml.includes('href="/alpha/"'));
  assert.ok(rootHtml.includes('href="/beta/"'));

  const asset = await fetch(`${baseUrl}/_hub/styles.css`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /text\/css/);
  assert.ok((await asset.text()).includes('--brand'));

  const missing = await fetch(`${baseUrl}/rota-inexistente`);
  assert.equal(missing.status, 404);
  assert.ok((await missing.text()).includes('Erro 404'));

  const unknownApi = await fetch(`${baseUrl}/api/alpha/nao-existe`);
  assert.equal(unknownApi.status, 404);
  assert.ok((await unknownApi.text()).includes('Erro 404'));

  const unknownOutside = await fetch(`${baseUrl}/api/desconhecido/x`);
  assert.equal(unknownOutside.status, 404);
  assert.ok((await unknownOutside.text()).includes('Erro 404'));
});

test('apps abrem em /slug/, assets carregam, /slug redireciona e deep links funcionam', async () => {
  const redirect = await fetch(`${baseUrl}/alpha`, { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/alpha/');

  const home = await fetch(`${baseUrl}/alpha/`);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.ok(html.includes('Fixture alpha'));
  assert.ok(html.includes('src="/alpha/assets/app.js"'));

  const appJs = await fetch(`${baseUrl}/alpha/assets/app.js`);
  assert.equal(appJs.status, 200);
  assert.match(appJs.headers.get('content-type'), /javascript/);
  assert.ok((await appJs.text()).includes('/api/alpha/hello'));

  const publicAsset = await fetch(`${baseUrl}/alpha/social-card.svg`);
  assert.equal(publicAsset.status, 200);
  assert.match(publicAsset.headers.get('content-type'), /image\/svg\+xml/);

  // refresh em deep link cai no index.html do app (fallback SPA)
  const deep = await fetch(`${baseUrl}/alpha/eventos/2027-stuttgart/1`);
  assert.equal(deep.status, 200);
  assert.match(deep.headers.get('content-type'), /text\/html/);
  assert.equal(await deep.text(), html);

  // 404 de asset/rota não vaza para o index de outro app
  const betaHome = await fetch(`${baseUrl}/beta/`);
  assert.equal(betaHome.status, 200);
  assert.ok((await betaHome.text()).includes('Fixture beta'));
});

test('API estática preserva método, query, JSON e devolve os envs do próprio app', async () => {
  const get = await fetchJson('/api/alpha/hello?x=1&x=2&y=ok');
  assert.equal(get.response.status, 200);
  assert.equal(get.json.ok, true);
  assert.deepEqual(get.json.query, { x: ['1', '2'], y: 'ok' });
  assert.equal(get.json.env.url, 'https://alpha.example');
  assert.equal(get.json.env.token, 'alpha-token');
  assert.equal(get.json.env.cron, 'shared-secret');
  assert.equal(get.json.env.seed, null);
  assert.equal(get.json.env.kvUrl, null);
  assert.equal(get.json.env.prefixedOnly, null);

  // Nenhum nome canônico antigo nem variável prefixada de qualquer app sobra.
  // (UPSTASH_REDIS_REST_URL/TOKEN existem, mas com os valores do alpha.)
  for (const forbidden of [
    'KV_REST_API_URL',
    'KV_REST_API_TOKEN',
    'SEED_SECRET',
    'ALPHA_UPSTASH_REDIS_REST_URL',
    'BETA_UPSTASH_REDIS_REST_URL',
    'ALPHA_UPSTASH_REDIS_REST_TOKEN',
    'BETA_UPSTASH_REDIS_REST_TOKEN',
  ]) {
    assert.ok(!get.json.envKeys.includes(forbidden), `${forbidden} não deveria estar no ambiente`);
  }
  assert.ok(get.json.envKeys.includes('UPSTASH_REDIS_REST_URL'));
  assert.ok(get.json.envKeys.includes('UPSTASH_REDIS_REST_TOKEN'));
  assert.ok(get.json.envKeys.includes('CRON_SECRET'));
  assert.ok(get.json.envKeys.includes('UNRELATED_VALUE'));

  const post = await fetchJson('/api/alpha/hello', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ team: ['pikachu'], nested: { ok: true } }),
  });
  assert.equal(post.response.status, 200);
  assert.equal(post.json.method, 'POST');
  assert.deepEqual(post.json.received, { team: ['pikachu'], nested: { ok: true } });

  const notAllowed = await fetchJson('/api/alpha/hello', { method: 'PUT' });
  assert.equal(notAllowed.response.status, 405);
  assert.equal(notAllowed.json.error, 'Method not allowed');
});

test('API do beta vê somente o próprio ambiente', async () => {
  const beta = await fetchJson('/api/beta/hello');
  assert.equal(beta.response.status, 200);
  assert.equal(beta.json.env.url, 'https://beta.example');
  assert.equal(beta.json.env.token, 'beta-token');
  assert.equal(beta.json.env.cron, 'shared-secret');
  assert.equal(beta.json.env.seed, null);
  for (const key of beta.json.envKeys) {
    assert.ok(!key.startsWith('ALPHA_'), 'beta não deve ver prefixo do alpha');
    assert.ok(!key.startsWith('BETA_'), 'prefixos do próprio app são consumidos no banner');
  }
});

test('API dinâmica recebe o parâmetro do path como query e preserva headers', async () => {
  const result = await fetchJson('/api/alpha/events/2027-stuttgart?extra=sim', {
    headers: { 'x-test-origin': 'integration' },
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.json.slug, '2027-stuttgart');
  assert.equal(result.json.extra, 'sim');
  assert.equal(result.json.method, 'GET');
  assert.equal(result.json.origin, 'integration');

  const beta = await fetchJson('/api/beta/events/meu-evento');
  assert.equal(beta.response.status, 200);
  assert.equal(beta.json.slug, 'meu-evento');
});

test('verifyOutput detecta output adulterado', async () => {
  const copyDir = path.join(workDir, 'output-copy');
  await cp(outputDir, copyDir, { recursive: true });
  await rm(path.join(copyDir, 'functions', 'api', 'alpha', '__router.func', 'index.mjs'));
  await assert.rejects(
    () =>
      verifyOutput({
        outputDir: copyDir,
        registry: buildResult.registry,
        report: buildResult.report,
        log: () => {},
      }),
    /handler|ausente/i,
  );

  // Referência de API sem prefixo também deve ser detectada.
  const copyDir2 = path.join(workDir, 'output-copy2');
  await cp(outputDir, copyDir2, { recursive: true });
  const jsFile = path.join(copyDir2, 'static', 'alpha', 'assets', 'app.js');
  const original = await readFile(jsFile, 'utf8');
  await writeFixtureFile(jsFile, `${original}\nfetch('/api/hello');\n`);
  await assert.rejects(
    () =>
      verifyOutput({
        outputDir: copyDir2,
        registry: buildResult.registry,
        report: buildResult.report,
        log: () => {},
      }),
    /sem prefixo do site/i,
  );
});
