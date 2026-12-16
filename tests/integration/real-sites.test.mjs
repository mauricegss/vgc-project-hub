/**
 * Testes de integração contra o output REAL do Hub (`.vercel/output`).
 *
 * Requer `npm run build` antes. Sem output, os testes são pulados — exceto
 * quando `HUB_REAL_TEST=1` (CI), caso em que ausência de output é falha.
 *
 * Upstash é substituído por um servidor REST falso local, com um "banco"
 * separado por app (my-teams, channel-teams, top-teams) e token próprio, para
 * provar que cada API usa mesmo o seu banco e o seu ambiente prefixado.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { startEmulator } from '../../scripts/lib/emulator.mjs';
import { startFakeUpstash } from '../helpers/fake-upstash.mjs';
import { ROOT } from '../helpers/fixtures.mjs';

const outputDir = path.join(ROOT, '.vercel', 'output');
const hasOutput =
  existsSync(path.join(outputDir, 'config.json')) &&
  existsSync(path.join(outputDir, 'static', 'index.html'));

if (!hasOutput) {
  if (process.env.HUB_REAL_TEST === '1') {
    throw new Error(
      'HUB_REAL_TEST=1 exige `.vercel/output` construído antes (npm run build).',
    );
  }
  test('sites reais (output ausente — rode npm run build)', { skip: true }, () => {});
}

const realTest = hasOutput ? test : test.skip;

let fake;
let emulator;
let baseUrl;
let manifest;
let seedEvents = null;

const json = async (urlPath, init = {}) => {
  const response = await fetch(`${baseUrl}${urlPath}`, { redirect: 'manual', ...init });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // resposta não-JSON
  }
  return { response, text, body, status: response.status };
};

const postJson = (urlPath, value, headers = {}) =>
  json(urlPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(value),
  });

const setJson = (db, key, value) => {
  fake.store(db).values.set(key, { value: JSON.stringify(value) });
};
const getJson = (db, key) => {
  const entry = fake.store(db).values.get(key);
  return entry ? JSON.parse(entry.value) : undefined;
};
const hasKey = (db, key) => fake.store(db).values.has(key);

const storeEnv = (upstash, extra = {}) => ({
  MY_TEAMS_UPSTASH_REDIS_REST_URL: upstash.urlFor('my-teams'),
  MY_TEAMS_UPSTASH_REDIS_REST_TOKEN: upstash.tokenFor('my-teams'),
  CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL: upstash.urlFor('channel-teams'),
  CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN: upstash.tokenFor('channel-teams'),
  TOP_TEAMS_UPSTASH_REDIS_REST_URL: upstash.urlFor('top-teams'),
  TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN: upstash.tokenFor('top-teams'),
  TOP_TEAMS_SEED_SECRET: 'seed-top',
  CRON_SECRET: 'cron-shared',
  // Nomes canônicos "envenenados": se o isolamento falhar, as APIs quebram
  // (URL/token inválidos) ou usam dados errados, e os testes abaixo falham.
  UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:9/stale',
  UPSTASH_REDIS_REST_TOKEN: 'stale-token',
  KV_REST_API_URL: 'http://127.0.0.1:9/kv-stale',
  KV_REST_API_TOKEN: 'kv-stale-token',
  SEED_SECRET: 'seed-stale',
  DEBUG_FRAMES: '1',
  ...extra,
});

before(async () => {
  if (!hasOutput) return;

  manifest = JSON.parse(
    await readFile(path.join(outputDir, 'static', 'hub-manifest.json'), 'utf8'),
  );

  fake = await startFakeUpstash({
    databases: {
      'my-teams': { token: 'my-token' },
      'channel-teams': { token: 'channel-token' },
      'top-teams': { token: 'top-token' },
    },
  });
  emulator = await startEmulator({
    outputDir,
    env: storeEnv(fake),
    log: () => {},
  });
  baseUrl = emulator.url;
});

after(async () => {
  if (emulator) await emulator.close();
  if (fake) await fake.close();
});

realTest('landing, assets do Hub, manifesto, redirects e 404', async () => {
  const root = await fetch(`${baseUrl}/`, { redirect: 'manual' });
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/);
  const html = await root.text();
  for (const slug of ['my-teams', 'channel-teams', 'top-teams']) {
    assert.ok(html.includes(`href="/${slug}/"`), `landing deve linkar /${slug}/`);
    assert.ok(html.includes(`href="/${slug}"`) === false, 'link deve ter barra final');
  }
  assert.ok(html.includes('/_hub/styles.css'));
  assert.ok(html.includes('/_hub/landing.js'));
  assert.ok(html.includes('/_hub/favicon.svg'));
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(html), 'sem placeholders não substituídos');

  const css = await fetch(`${baseUrl}/_hub/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  assert.ok((await css.text()).length > 500);

  const js = await fetch(`${baseUrl}/_hub/landing.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.ok((await js.text()).length > 100);

  const icon = await fetch(`${baseUrl}/_hub/favicon.svg`);
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type'), /svg/);

  const manifestRes = await fetch(`${baseUrl}/hub-manifest.json`);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type'), /application\/json/);
  const servedManifest = await manifestRes.json();
  assert.equal(servedManifest.manifestVersion, 1);
  assert.equal(servedManifest.hub.name, 'VGC Hub');
  assert.deepEqual(
    servedManifest.sites.map((site) => site.slug),
    ['my-teams', 'channel-teams', 'top-teams'],
  );
  for (const site of servedManifest.sites) {
    assert.equal(site.status, 'live');
    assert.match(site.commit, /^[0-9a-f]{40}$/, `${site.slug}: commit deve ser SHA completo`);
    assert.match(site.repo, /^https:\/\/github\.com\/mauricegss\/vgc-/);
    assert.equal(site.apiBase, `/api/${site.slug}`);
    assert.ok(!Number.isNaN(Date.parse(site.builtAt)));
    assert.ok(Array.isArray(site.endpoints));
  }
  const bySlug = Object.fromEntries(servedManifest.sites.map((site) => [site.slug, site]));
  assert.deepEqual(bySlug['my-teams'].crons, []);
  assert.deepEqual(bySlug['channel-teams'].crons, [
    { path: '/api/channel-teams/sync', schedule: '0 6 * * *' },
  ]);
  assert.deepEqual(bySlug['top-teams'].crons, [
    { path: '/api/top-teams/sync', schedule: '30 6 * * *' },
  ]);
  assert.deepEqual(bySlug['channel-teams'].env.share, ['CRON_SECRET']);
  const topEvents = bySlug['top-teams'].endpoints.find((e) => e.key === 'events/[slug]');
  assert.ok(topEvents?.dynamic);
  assert.deepEqual(topEvents.params, ['slug']);
  assert.equal(topEvents.path, '/api/top-teams/events/:slug');

  // IDs e slugs dos endpoints não vazam para o namespace de outro app.
  for (const site of servedManifest.sites) {
    for (const endpoint of site.endpoints) {
      assert.ok(endpoint.path.startsWith(`/api/${site.slug}/`));
    }
  }

  for (const slug of ['my-teams', 'channel-teams', 'top-teams']) {
    const redirect = await fetch(`${baseUrl}/${slug}`, { redirect: 'manual' });
    assert.equal(redirect.status, 308, `/${slug} deve redirecionar`);
    assert.equal(redirect.headers.get('location'), `/${slug}/`);
  }

  const missingRoot = await fetch(`${baseUrl}/rota-que-nao-existe`);
  assert.equal(missingRoot.status, 404);
  const missingHtml = await missingRoot.text();
  assert.ok(missingHtml.includes('Erro 404'));
  assert.ok(missingHtml.includes('href="/"'));

  const missingApi = await fetch(`${baseUrl}/api/nao-existe/x`);
  assert.equal(missingApi.status, 404);
  assert.ok((await missingApi.text()).includes('Erro 404'));

  const missingSiteApi = await fetch(`${baseUrl}/api/my-teams/nao-existe`);
  assert.equal(missingSiteApi.status, 404);
  assert.ok((await missingSiteApi.text()).includes('Erro 404'));

  // Caminho legado /frames/* é reescrito para /channel-teams/frames/*; como o
  // arquivo não existe no output, precisa dar 404 (não cair no index do app).
  const legacyMissing = await fetch(`${baseUrl}/frames/nao-existe.jpg`);
  assert.equal(legacyMissing.status, 404);
  assert.ok((await legacyMissing.text()).includes('Erro 404'));
});

realTest('os três sites abrem em /slug/, assets carregam, deep links servem o index do app', async () => {
  const expectedTitles = {
    'my-teams': 'VGC Team Space',
    'channel-teams': 'VGC Channel Teams',
    'top-teams': 'VGC Top Teams',
  };

  for (const [slug, title] of Object.entries(expectedTitles)) {
    const home = await fetch(`${baseUrl}/${slug}/`);
    assert.equal(home.status, 200, `${slug} deve abrir`);
    assert.match(home.headers.get('content-type'), /text\/html/);
    const html = await home.text();
    assert.ok(html.includes(`<title>${title}`), `${slug}: título esperado`);
    assert.ok(html.includes(`/${slug}/assets/`), `${slug}: assets devem estar sob /${slug}/`);
    assert.ok(!/(?:src|href)="\/assets\//.test(html), `${slug}: não pode referenciar /assets/ da raiz`);

    const script = html.match(/<script[^>]+src="(\/[^"]+\.js)"/)?.[1];
    const style = html.match(/<link[^>]+href="(\/[^"]+\.css)"/)?.[1];
    assert.ok(script?.startsWith(`/${slug}/assets/`), `${slug}: script prefixado`);
    assert.ok(style?.startsWith(`/${slug}/assets/`), `${slug}: css prefixado`);

    const scriptRes = await fetch(`${baseUrl}${script}`);
    assert.equal(scriptRes.status, 200);
    assert.match(scriptRes.headers.get('content-type'), /javascript/);
    const scriptText = await scriptRes.text();
    assert.ok(scriptText.length > 1000);
    for (const match of scriptText.matchAll(/\/api\/[A-Za-z0-9_\-/]*/g)) {
      assert.ok(
        match[0].startsWith(`/api/${slug}/`),
        `${slug}: bundle não pode chamar API sem o prefixo: ${match[0]}`,
      );
    }

    const styleRes = await fetch(`${baseUrl}${style}`);
    assert.equal(styleRes.status, 200);
    assert.match(styleRes.headers.get('content-type'), /text\/css/);
    assert.ok((await styleRes.text()).length > 500);

    // Deep link/refresh: sempre o index.html do próprio app.
    for (const deep of [`/${slug}/eventos/2027-stuttgart/1`, `/${slug}/rota-profunda`]) {
      const res = await fetch(`${baseUrl}${deep}`);
      assert.equal(res.status, 200, `${deep} deve servir o app`);
      assert.match(res.headers.get('content-type'), /text\/html/);
      const deepHtml = await res.text();
      assert.ok(deepHtml.includes(`/${slug}/assets/`));
      assert.ok(deepHtml.includes(`<title>${title}`));
    }
  }

  // Arquivos de public/ dos apps originais continuam acessíveis sob o slug.
  for (const file of ['my-teams/favicon.svg', 'my-teams/icons.svg']) {
    const res = await fetch(`${baseUrl}/${file}`);
    assert.equal(res.status, 200, `/${file} deve existir`);
    assert.match(res.headers.get('content-type'), /svg/);
  }

  const topIndex = await (
    await fetch(`${baseUrl}/top-teams/index.html`)
  ).text();
  assert.ok(topIndex.includes('content="/top-teams/og-image.png"'));
  assert.ok(!topIndex.includes('content="/og-image.png"'));
  const og = await fetch(`${baseUrl}/top-teams/og-image.png`);
  assert.equal(og.status, 200);
  assert.match(og.headers.get('content-type'), /image\/png/);
  const robots = await fetch(`${baseUrl}/top-teams/robots.txt`);
  assert.equal(robots.status, 200);
  assert.ok((await robots.text()).length > 0);
});

realTest('my-teams: API preserva CRUD, validações, erros e usa só o banco my-teams', async () => {
  const empty = await json('/api/my-teams/teams');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, []);

  const teams = [
    { id: 'time-1', name: 'Time Um', pokemon: [{ name: 'Pikachu' }] },
    { id: 'time-2', name: 'Time Dois', pokemon: [] },
  ];
  const saved = await postJson('/api/my-teams/teams', teams);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { ok: true });

  const loaded = await json('/api/my-teams/teams');
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.body, teams);

  assert.deepEqual(getJson('my-teams', 'vgc_teams'), teams);
  assert.ok(!hasKey('channel-teams', 'vgc_teams'));
  assert.ok(!hasKey('top-teams', 'vgc_teams'));

  const invalid = await postJson('/api/my-teams/teams', { not: 'an array' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: 'Payload must be an array.' });

  const notAllowed = await json('/api/my-teams/teams', { method: 'PUT' });
  assert.equal(notAllowed.status, 405);
  assert.deepEqual(notAllowed.body, { error: 'Method not allowed' });

  // copies: GET devolve objeto (ou {}), POST grava JSON.
  const copiesEmpty = await json('/api/my-teams/copies');
  assert.equal(copiesEmpty.status, 200);
  assert.deepEqual(copiesEmpty.body, {});

  const copiesPayload = { 'time-1': 2, 'time-2': 0 };
  const copiesSaved = await postJson('/api/my-teams/copies', copiesPayload);
  assert.equal(copiesSaved.status, 200);
  assert.deepEqual(copiesSaved.body, { ok: true });
  assert.deepEqual((await json('/api/my-teams/copies')).body, copiesPayload);
  assert.deepEqual(getJson('my-teams', 'vgc_copies'), copiesPayload);

  const copiesNotAllowed = await json('/api/my-teams/copies', { method: 'DELETE' });
  assert.equal(copiesNotAllowed.status, 405);
});

realTest('channel-teams: canais, times, favoritos e lock de sync preservam o comportamento original', async () => {
  // Listas vazias iniciais.
  assert.deepEqual((await json('/api/channel-teams/channels')).body, {
    channels: [],
    meta: {},
  });
  assert.deepEqual((await json('/api/channel-teams/teams')).body, { teams: [] });
  assert.deepEqual((await json('/api/channel-teams/favorites')).body, { favorites: [] });

  // Favoritos: POST valida, adiciona e ordena por publishedAt desc; DELETE remove.
  const invalidFav = await postJson('/api/channel-teams/favorites', { team: { id: 1 } });
  assert.equal(invalidFav.status, 400);
  const noBodyFav = await json('/api/channel-teams/favorites', { method: 'POST' });
  assert.equal(noBodyFav.status, 400);

  const favOld = {
    id: 'videoA#paste1',
    videoId: 'videoA',
    videoTitle: 'Vídeo A',
    team: [],
    publishedAt: '2026-12-10T10:00:00.000Z',
  };
  const favNew = {
    id: 'videoB#paste2',
    videoId: 'videoB',
    videoTitle: 'Vídeo B',
    team: [],
    publishedAt: '2026-12-12T10:00:00.000Z',
  };

  const addOld = await postJson('/api/channel-teams/favorites', { team: favOld });
  assert.equal(addOld.status, 200);
  assert.deepEqual(addOld.body.favorites.map((t) => t.id), [favOld.id]);

  const addNew = await postJson('/api/channel-teams/favorites', { team: favNew });
  assert.equal(addNew.status, 200);
  assert.deepEqual(addNew.body.favorites.map((t) => t.id), [favNew.id, favOld.id]);

  const addDuplicate = await postJson('/api/channel-teams/favorites', { team: favOld });
  assert.equal(addDuplicate.status, 200);
  assert.equal(addDuplicate.body.favorites.length, 2);

  assert.deepEqual(getJson('channel-teams', 'vgc_new_favorites'), [favNew, favOld]);

  const delFavNoId = await json('/api/channel-teams/favorites', { method: 'DELETE' });
  assert.equal(delFavNoId.status, 400);
  const delFav = await json(
    `/api/channel-teams/favorites?id=${encodeURIComponent(favOld.id)}`,
    { method: 'DELETE' },
  );
  assert.equal(delFav.status, 200);
  assert.deepEqual(delFav.body.favorites.map((t) => t.id), [favNew.id]);
  const favNotAllowed = await json('/api/channel-teams/favorites', { method: 'PUT' });
  assert.equal(favNotAllowed.status, 405);

  // Canais/times: semeia o banco do app e testa GET/DELETE (sem chamar a rede).
  const channelA = {
    id: 'UCcanalA',
    name: 'Canal A',
    handle: '@canalA',
    url: 'https://www.youtube.com/@canalA',
    addedAt: '2026-12-01T00:00:00.000Z',
  };
  const channelB = {
    id: 'UCcanalB',
    name: 'Canal B',
    url: 'https://www.youtube.com/channel/UCcanalB',
    addedAt: '2026-12-02T00:00:00.000Z',
  };
  const teamA = { id: 'videoA#paste1', videoId: 'videoA', channelId: 'UCcanalA', team: [] };
  const teamB = { id: 'videoB#paste2', videoId: 'videoB', channelId: 'UCcanalB', team: [] };
  setJson('channel-teams', 'vgc_new_channels', [channelA, channelB]);
  setJson('channel-teams', 'vgc_new_teams', [teamA, teamB]);
  setJson('channel-teams', 'vgc_new_seen_videos', ['videoA', 'videoB']);
  setJson('channel-teams', 'vgc_new_meta', { lastSyncAt: '2026-12-15T06:00:00.000Z' });
  const blankFavorites = await json('/api/channel-teams/favorites');
  assert.ok(Array.isArray(blankFavorites.body.favorites));

  const channels = await json('/api/channel-teams/channels');
  assert.equal(channels.status, 200);
  assert.deepEqual(channels.body.channels.map((c) => c.id), ['UCcanalA', 'UCcanalB']);
  assert.equal(channels.body.meta.lastSyncAt, '2026-12-15T06:00:00.000Z');

  const teams = await json('/api/channel-teams/teams');
  assert.equal(teams.status, 200);
  assert.equal(teams.body.teams.length, 2);

  const badAdd = await postJson('/api/channel-teams/channels', {});
  assert.equal(badAdd.status, 400);
  assert.ok(badAdd.body.error);

  const delNoId = await json('/api/channel-teams/channels', { method: 'DELETE' });
  assert.equal(delNoId.status, 400);

  const delChannel = await json('/api/channel-teams/channels?id=UCcanalA', {
    method: 'DELETE',
  });
  assert.equal(delChannel.status, 200);
  assert.deepEqual(delChannel.body, {
    channels: [channelB],
    removedTeams: 1,
  });
  assert.deepEqual(getJson('channel-teams', 'vgc_new_channels'), [channelB]);
  assert.deepEqual(getJson('channel-teams', 'vgc_new_teams'), [teamB]);
  assert.deepEqual(getJson('channel-teams', 'vgc_new_seen_videos'), ['videoB']);
  assert.deepEqual((await json('/api/channel-teams/teams')).body.teams, [teamB]);

  const chanNotAllowed = await json('/api/channel-teams/channels', { method: 'PUT' });
  assert.equal(chanNotAllowed.status, 405);

  // Sync: sem auth = 401; com CRON_SECRET compartilhado e lock ocupado = 409
  // (caminho de lock impede qualquer chamada de rede ao YouTube).
  const noAuth = await json('/api/channel-teams/sync');
  assert.equal(noAuth.status, 401);
  const wrongAuth = await json('/api/channel-teams/sync', {
    headers: { authorization: 'Bearer segredo-errado' },
  });
  assert.equal(wrongAuth.status, 401);

  setJson('channel-teams', 'vgc_new_sync_lock', Date.now());
  try {
    const lockedCron = await json('/api/channel-teams/sync', {
      headers: { authorization: 'Bearer cron-shared' },
    });
    assert.equal(lockedCron.status, 409);
    assert.equal(lockedCron.body.locked, true);

    const lockedPost = await json('/api/channel-teams/sync', { method: 'POST' });
    assert.equal(lockedPost.status, 409);
    assert.equal(lockedPost.body.locked, true);
  } finally {
    fake.store('channel-teams').values.delete('vgc_new_sync_lock');
  }

  const syncNotAllowed = await json('/api/channel-teams/sync', { method: 'PUT' });
  assert.equal(syncNotAllowed.status, 405);

  // Nada disso tocou os bancos dos outros apps.
  assert.ok(!hasKey('my-teams', 'vgc_new_channels'));
  assert.ok(!hasKey('top-teams', 'vgc_new_channels'));
});

realTest('top-teams: seed automático, health, evento dinâmico, seed protegido e sync com cron', async () => {
  assert.ok(!hasKey('top-teams', 'vgc-top-teams:v1:payload'));

  const first = await json('/api/top-teams/events');
  assert.equal(first.status, 200);
  assert.equal(first.body.storage, 'bundled', 'primeiro GET grava o seed versionado');
  assert.equal(first.body.stale, true, 'seed antigo é marcado como stale');
  assert.ok(Array.isArray(first.body.events));
  assert.ok(first.body.events.length > 0);
  assert.ok(Array.isArray(first.body.pendingEvents));
  assert.ok(hasKey('top-teams', 'vgc-top-teams:v1:payload'));

  seedEvents = first.body.events;
  for (const event of seedEvents) {
    assert.equal(typeof event.slug, 'string');
    assert.ok(Array.isArray(event.placements));
  }

  const second = await json('/api/top-teams/events');
  assert.equal(second.status, 200);
  assert.equal(second.body.storage, 'upstash');
  assert.equal(second.body.events.length, seedEvents.length);

  const health = await json('/api/top-teams/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.storage, 'upstash');
  assert.equal(health.body.upstashConfigured, true);
  assert.equal(health.body.season, second.body.season);
  assert.equal(health.body.generatedAt, second.body.generatedAt);
  assert.deepEqual(
    health.body.events.map((e) => [e.slug, e.teams]),
    seedEvents.map((e) => [e.slug, e.placements.length]),
  );

  // Rota dinâmica: o parâmetro do path vira req.query.slug.
  const firstEvent = seedEvents[0];
  const detail = await json(`/api/top-teams/events/${encodeURIComponent(firstEvent.slug)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.slug, firstEvent.slug);
  assert.equal(detail.body.name, firstEvent.name);
  assert.deepEqual(detail.body.placements, firstEvent.placements);
  assert.equal(detail.body.storage, 'upstash');

  const missing = await json('/api/top-teams/events/evento-inexistente');
  assert.equal(missing.status, 404);
  assert.ok(missing.body.error.includes('encontrado'));
  assert.ok(missing.body.error.includes('evento-inexistente'));

  const tooDeep = await fetch(`${baseUrl}/api/top-teams/events/a/b`);
  assert.equal(tooDeep.status, 404);

  // Seed: protegido por x-seed-secret, que o Hub entrega via TOP_TEAMS_SEED_SECRET.
  const seedNoHeader = await json('/api/top-teams/seed', { method: 'POST' });
  assert.equal(seedNoHeader.status, 401);
  const seedWrong = await json('/api/top-teams/seed', {
    method: 'POST',
    headers: { 'x-seed-secret': 'seed-stale' },
  });
  assert.equal(seedWrong.status, 401, 'SEED_SECRET antigo do ambiente não pode valer');

  const seedOk = await json('/api/top-teams/seed', {
    method: 'POST',
    headers: { 'x-seed-secret': 'seed-top' },
  });
  assert.equal(seedOk.status, 200);
  assert.deepEqual(seedOk.body, {
    ok: true,
    storage: 'upstash',
    events: seedEvents.length,
    generatedAt: second.body.generatedAt,
  });
  const seedNotAllowed = await json('/api/top-teams/seed', { method: 'GET' });
  assert.equal(seedNotAllowed.status, 405);

  // Sync: cron GET exige Bearer CRON_SECRET (compartilhado); lock ocupado 409
  // evita qualquer chamada de rede às fontes externas.
  const syncNoAuth = await json('/api/top-teams/sync');
  assert.equal(syncNoAuth.status, 401);
  const syncWrong = await json('/api/top-teams/sync', {
    headers: { authorization: 'Bearer errado' },
  });
  assert.equal(syncWrong.status, 401);

  fake.store('top-teams').values.set('vgc-top-teams:v1:sync-lock', { value: 'lock-teste' });
  try {
    const cron = await json('/api/top-teams/sync', {
      headers: { authorization: 'Bearer cron-shared' },
    });
    assert.equal(cron.status, 409);
    assert.equal(cron.body.locked, true);

    const manual = await postJson('/api/top-teams/sync', { force: true });
    assert.equal(manual.status, 409);
    assert.equal(manual.body.locked, true);
  } finally {
    fake.store('top-teams').values.delete('vgc-top-teams:v1:sync-lock');
  }

  const syncNotAllowed = await json('/api/top-teams/sync', { method: 'PUT' });
  assert.equal(syncNotAllowed.status, 405);

  // A API do top-teams não escreveu nos bancos dos outros apps.
  assert.ok(!hasKey('my-teams', 'vgc-top-teams:v1:payload'));
  assert.ok(!hasKey('channel-teams', 'vgc-top-teams:v1:payload'));
});

realTest('top-teams sem TOP_TEAMS_SEED_SECRET: rota de seed responde 503 mesmo com SEED_SECRET vazado no projeto', async () => {
  const otherEnv = storeEnv(fake);
  delete otherEnv.TOP_TEAMS_SEED_SECRET;
  const other = await startEmulator({ outputDir, env: otherEnv, log: () => {} });
  try {
    const health = await fetch(`${other.url}/api/top-teams/health`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.equal(body.upstashConfigured, true);

    const seed = await fetch(`${other.url}/api/top-teams/seed`, {
      method: 'POST',
      headers: { 'x-seed-secret': 'seed-stale' },
    });
    assert.equal(seed.status, 503);
    const seedBody = await seed.json();
    assert.match(seedBody.error, /SEED_SECRET/);

    // O CRON_SECRET compartilhado continua disponível para o cron.
    const syncLockKey = 'vgc-top-teams:v1:sync-lock';
    fake.store('top-teams').values.set(syncLockKey, { value: 'lock-teste' });
    try {
      const cron = await fetch(`${other.url}/api/top-teams/sync`, {
        headers: { authorization: 'Bearer cron-shared' },
      });
      assert.equal(cron.status, 409);
    } finally {
      fake.store('top-teams').values.delete(syncLockKey);
    }
  } finally {
    await other.close();
  }
});

realTest('cada banco falso recebeu apenas requisições autenticadas com o próprio token', () => {
  const dbs = new Set(fake.requests.map((request) => request.db));
  for (const db of ['my-teams', 'channel-teams', 'top-teams']) {
    assert.ok(dbs.has(db), `banco ${db} deveria ter sido usado`);
  }
  for (const request of fake.requests) {
    assert.ok(
      ['my-teams', 'channel-teams', 'top-teams'].includes(request.db),
      `requisição estranha: ${request.method} ${request.path}`,
    );
  }
});
