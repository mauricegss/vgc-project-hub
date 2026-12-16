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

const registerCookie = async (slug, username, password = 'senha-de-teste-123') => {
  const res = await postJson(`/api/${slug}/auth/register`, { username, password });
  assert.equal(res.status, 201, `${slug}: registro de ${username}`);
  assert.equal(res.body.user.username, username);
  const setCookie = res.response.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /^vgc_session=[a-f0-9]{64};/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Max-Age=2592000/);
  return setCookie.split(';')[0];
};

const authed = (cookie, init = {}) => ({
  ...init,
  headers: { ...(init.headers ?? {}), cookie },
});

const postJsonAuthed = (urlPath, value, cookie) =>
  json(
    urlPath,
    authed(cookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    }),
  );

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
  assert.equal(servedManifest.hub.name, 'VGC Project Hub');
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
    'my-teams': 'VGC My Teams',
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

realTest('my-teams: auth, CRUD, validações, isolamento por conta e migração legada', async () => {
  // Sem sessão: 401 nas APIs de dados; método inválido continua 405.
  for (const [method, path] of [
    ['GET', '/api/my-teams/teams'],
    ['GET', '/api/my-teams/copies'],
    ['POST', '/api/my-teams/teams'],
    ['POST', '/api/my-teams/copies'],
  ]) {
    const unauth = await json(
      path,
      method === 'POST'
        ? { method, headers: { 'content-type': 'application/json' }, body: '[]' }
        : {},
    );
    assert.equal(unauth.status, 401, `${method} ${path} sem sessão`);
  }
  assert.equal((await json('/api/my-teams/teams', { method: 'PUT' })).status, 405);

  // Cadastro: validação de usuário/senha.
  const badUser = await postJson('/api/my-teams/auth/register', {
    username: 'a',
    password: 'senha-de-teste-123',
  });
  assert.equal(badUser.status, 400);
  const badPass = await postJson('/api/my-teams/auth/register', {
    username: 'tester',
    password: 'curta',
  });
  assert.equal(badPass.status, 400);
  assert.equal((await json('/api/my-teams/auth/login')).status, 405);

  // Dados legados (sem dono) + conta do dono: migram na primeira leitura.
  const legacyTeams = [{ id: 'legado-1', name: 'Time Legado' }];
  const legacyCopies = { 'legado-1': 3 };
  setJson('my-teams', 'vgc_teams', legacyTeams);
  setJson('my-teams', 'vgc_copies', legacyCopies);

  const ownerCookie = await registerCookie('my-teams', 'mauricegss');
  const ownerTeams = await json('/api/my-teams/teams', authed(ownerCookie));
  assert.equal(ownerTeams.status, 200);
  assert.deepEqual(ownerTeams.body, legacyTeams);
  assert.deepEqual(getJson('my-teams', 'vgc_my_teams:mauricegss:teams'), legacyTeams);
  const ownerCopies = await json('/api/my-teams/copies', authed(ownerCookie));
  assert.equal(ownerCopies.status, 200);
  assert.deepEqual(ownerCopies.body, legacyCopies);
  assert.deepEqual(getJson('my-teams', 'vgc_my_teams:mauricegss:copies'), legacyCopies);

  // Conta nova: duplicado bloqueia e os dados começam vazios.
  const duplicate = await postJson('/api/my-teams/auth/register', {
    username: 'mauricegss',
    password: 'outra-senha-123',
  });
  assert.equal(duplicate.status, 409);
  const testerCookie = await registerCookie('my-teams', 'tester');
  assert.deepEqual((await json('/api/my-teams/teams', authed(testerCookie))).body, []);
  assert.deepEqual((await json('/api/my-teams/copies', authed(testerCookie))).body, {});

  const teams = [
    { id: 'time-1', name: 'Time Um', pokemon: [{ name: 'Pikachu' }] },
    { id: 'time-2', name: 'Time Dois', pokemon: [] },
  ];
  const saved = await postJsonAuthed('/api/my-teams/teams', teams, testerCookie);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { ok: true });

  const loaded = await json('/api/my-teams/teams', authed(testerCookie));
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.body, teams);
  assert.deepEqual(getJson('my-teams', 'vgc_my_teams:tester:teams'), teams);
  // O dono continua com os dados dele.
  assert.deepEqual(getJson('my-teams', 'vgc_my_teams:mauricegss:teams'), legacyTeams);
  assert.ok(!hasKey('channel-teams', 'vgc_my_teams:tester:teams'));
  assert.ok(!hasKey('top-teams', 'vgc_my_teams:tester:teams'));

  const invalid = await postJsonAuthed('/api/my-teams/teams', { not: 'an array' }, testerCookie);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: 'Payload must be an array.' });

  const notAllowed = await json('/api/my-teams/teams', authed(testerCookie, { method: 'DELETE' }));
  assert.equal(notAllowed.status, 405);
  assert.deepEqual(notAllowed.body, { error: 'Method not allowed' });

  // copies: GET devolve objeto, POST grava JSON por conta.
  const copiesPayload = { 'time-1': 2, 'time-2': 0 };
  const copiesSaved = await postJsonAuthed('/api/my-teams/copies', copiesPayload, testerCookie);
  assert.equal(copiesSaved.status, 200);
  assert.deepEqual(copiesSaved.body, { ok: true });
  assert.deepEqual((await json('/api/my-teams/copies', authed(testerCookie))).body, copiesPayload);
  assert.deepEqual(getJson('my-teams', 'vgc_my_teams:tester:copies'), copiesPayload);
  const copiesNotAllowed = await json(
    '/api/my-teams/copies',
    authed(testerCookie, { method: 'DELETE' }),
  );
  assert.equal(copiesNotAllowed.status, 405);

  // Sessão: me, login, troca de senha e logout.
  const authCookie = await registerCookie('my-teams', 'authcheck', 'senha-original-123');
  const me = await json('/api/my-teams/auth/me', authed(authCookie));
  assert.equal(me.status, 200);
  assert.equal(me.body.user.username, 'authcheck');

  const wrongLogin = await postJson('/api/my-teams/auth/login', {
    username: 'authcheck',
    password: 'senha-errada-123',
  });
  assert.equal(wrongLogin.status, 401);
  const login = await postJson('/api/my-teams/auth/login', {
    username: 'authcheck',
    password: 'senha-original-123',
  });
  assert.equal(login.status, 200);
  const loginCookie = (login.response.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(loginCookie, /^vgc_session=[a-f0-9]{64}$/);

  const changed = await postJsonAuthed(
    '/api/my-teams/auth/password',
    { currentPassword: 'senha-original-123', newPassword: 'senha-nova-456' },
    loginCookie,
  );
  assert.equal(changed.status, 200);
  assert.equal(
    (
      await postJson('/api/my-teams/auth/login', {
        username: 'authcheck',
        password: 'senha-original-123',
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await postJson('/api/my-teams/auth/login', {
        username: 'authcheck',
        password: 'senha-nova-456',
      })
    ).status,
    200,
  );

  const logout = await json('/api/my-teams/auth/logout', authed(loginCookie, { method: 'POST' }));
  assert.equal(logout.status, 200);
  assert.match(logout.response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  assert.equal((await json('/api/my-teams/auth/me', authed(loginCookie))).status, 401);
});

realTest('channel-teams: auth, migração legada, isolamento por conta e regras de sync', async () => {
  // Sem sessão: 401 nas APIs de dados e no sync manual.
  assert.equal((await json('/api/channel-teams/channels')).status, 401);
  assert.equal((await json('/api/channel-teams/teams')).status, 401);
  assert.equal((await json('/api/channel-teams/favorites')).status, 401);
  assert.equal((await postJson('/api/channel-teams/favorites', {})).status, 401);
  assert.equal((await json('/api/channel-teams/sync', { method: 'POST' })).status, 401);

  // Semeia os dados legados antes de a conta do dono existir.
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
  const legacyFav = {
    id: 'videoLegado#paste0',
    videoId: 'videoLegado',
    videoTitle: 'Favorito legado',
    team: [],
    publishedAt: '2026-12-05T10:00:00.000Z',
  };
  setJson('channel-teams', 'vgc_new_channels', [channelA, channelB]);
  setJson('channel-teams', 'vgc_new_teams', [teamA, teamB]);
  setJson('channel-teams', 'vgc_new_favorites', [legacyFav]);
  setJson('channel-teams', 'vgc_new_seen_videos', ['videoA', 'videoB']);
  setJson('channel-teams', 'vgc_new_meta', { lastSyncAt: '2026-12-15T06:00:00.000Z' });

  const ownerCookie = await registerCookie('channel-teams', 'mauricegss');

  const channels = await json('/api/channel-teams/channels', authed(ownerCookie));
  assert.equal(channels.status, 200);
  assert.deepEqual(channels.body.channels.map((c) => c.id), ['UCcanalA', 'UCcanalB']);
  assert.equal(channels.body.meta.lastSyncAt, '2026-12-15T06:00:00.000Z');
  assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:channels'), [
    channelA,
    channelB,
  ]);
  assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:meta'), {
    lastSyncAt: '2026-12-15T06:00:00.000Z',
  });

  const teams = await json('/api/channel-teams/teams', authed(ownerCookie));
  assert.equal(teams.status, 200);
  assert.equal(teams.body.teams.length, 2);
  const favorites = await json('/api/channel-teams/favorites', authed(ownerCookie));
  assert.equal(favorites.status, 200);
  assert.deepEqual(favorites.body.favorites.map((t) => t.id), [legacyFav.id]);

  // Outra conta não vê nada dos dados do dono.
  const otherCookie = await registerCookie('channel-teams', 'outro');
  assert.deepEqual(
    (await json('/api/channel-teams/channels', authed(otherCookie))).body,
    { channels: [], meta: {} },
  );
  assert.deepEqual((await json('/api/channel-teams/teams', authed(otherCookie))).body, {
    teams: [],
  });
  assert.deepEqual((await json('/api/channel-teams/favorites', authed(otherCookie))).body, {
    favorites: [],
  });

  // Favoritos: valida, adiciona, ordena e remove — só na conta do dono.
  const invalidFav = await postJsonAuthed(
    '/api/channel-teams/favorites',
    { team: { id: 1 } },
    ownerCookie,
  );
  assert.equal(invalidFav.status, 400);
  const noBodyFav = await json(
    '/api/channel-teams/favorites',
    authed(ownerCookie, { method: 'POST' }),
  );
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

  const addOld = await postJsonAuthed('/api/channel-teams/favorites', { team: favOld }, ownerCookie);
  assert.equal(addOld.status, 200);
  assert.deepEqual(addOld.body.favorites.map((t) => t.id), [favOld.id, legacyFav.id]);

  const addNew = await postJsonAuthed('/api/channel-teams/favorites', { team: favNew }, ownerCookie);
  assert.equal(addNew.status, 200);
  assert.deepEqual(addNew.body.favorites.map((t) => t.id), [favNew.id, favOld.id, legacyFav.id]);

  const addDuplicate = await postJsonAuthed(
    '/api/channel-teams/favorites',
    { team: favOld },
    ownerCookie,
  );
  assert.equal(addDuplicate.status, 200);
  assert.equal(addDuplicate.body.favorites.length, 3);
  assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:favorites'), [
    favNew,
    favOld,
    legacyFav,
  ]);

  const delFavNoId = await json(
    '/api/channel-teams/favorites',
    authed(ownerCookie, { method: 'DELETE' }),
  );
  assert.equal(delFavNoId.status, 400);
  const delFav = await json(
    `/api/channel-teams/favorites?id=${encodeURIComponent(favOld.id)}`,
    authed(ownerCookie, { method: 'DELETE' }),
  );
  assert.equal(delFav.status, 200);
  assert.deepEqual(delFav.body.favorites.map((t) => t.id), [favNew.id, legacyFav.id]);
  const favNotAllowed = await json(
    '/api/channel-teams/favorites',
    authed(ownerCookie, { method: 'PUT' }),
  );
  assert.equal(favNotAllowed.status, 405);

  // Canais/times: validações, remoção em cascata e chaves por conta.
  const badAdd = await postJsonAuthed('/api/channel-teams/channels', {}, ownerCookie);
  assert.equal(badAdd.status, 400);
  assert.ok(badAdd.body.error);

  const delNoId = await json(
    '/api/channel-teams/channels',
    authed(ownerCookie, { method: 'DELETE' }),
  );
  assert.equal(delNoId.status, 400);

  const delChannel = await json(
    '/api/channel-teams/channels?id=UCcanalA',
    authed(ownerCookie, { method: 'DELETE' }),
  );
  assert.equal(delChannel.status, 200);
  assert.deepEqual(delChannel.body, {
    channels: [channelB],
    removedTeams: 1,
  });
  assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:channels'), [channelB]);
  assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:teams'), [teamB]);
  assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:seen_videos'), ['videoB']);
  assert.deepEqual((await json('/api/channel-teams/teams', authed(ownerCookie))).body.teams, [
    teamB,
  ]);
  // A migração não apaga os registros legados.
  assert.deepEqual(getJson('channel-teams', 'vgc_new_channels'), [channelA, channelB]);
  assert.deepEqual(getJson('channel-teams', 'vgc_new_teams'), [teamA, teamB]);

  const chanNotAllowed = await json(
    '/api/channel-teams/channels',
    authed(ownerCookie, { method: 'PUT' }),
  );
  assert.equal(chanNotAllowed.status, 405);

  // Sync: cron exige Bearer CRON_SECRET; lock do dono devolve 409 sem rede.
  const noAuth = await json('/api/channel-teams/sync');
  assert.equal(noAuth.status, 401);
  const wrongAuth = await json('/api/channel-teams/sync', {
    headers: { authorization: 'Bearer segredo-errado' },
  });
  assert.equal(wrongAuth.status, 401);

  const lockKey = 'vgc_channel:mauricegss:sync_lock';
  setJson('channel-teams', lockKey, Date.now());
  try {
    const lockedCron = await json('/api/channel-teams/sync', {
      headers: { authorization: 'Bearer cron-shared' },
    });
    assert.equal(lockedCron.status, 409);
    assert.equal(lockedCron.body.locked, true);

    const lockedPost = await json(
      '/api/channel-teams/sync',
      authed(ownerCookie, { method: 'POST' }),
    );
    assert.equal(lockedPost.status, 409);
    assert.equal(lockedPost.body.locked, true);
  } finally {
    fake.store('channel-teams').values.delete(lockKey);
  }

  const syncNotAllowed = await json('/api/channel-teams/sync', { method: 'PUT' });
  assert.equal(syncNotAllowed.status, 405);

  // Nada disso tocou os bancos dos outros apps.
  assert.ok(!hasKey('my-teams', 'vgc_channel:mauricegss:channels'));
  assert.ok(!hasKey('top-teams', 'vgc_channel:mauricegss:channels'));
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
