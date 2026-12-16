/**
 * Testes de navegador (smoke e2e) contra o output REAL do Hub, emulando a
 * Vercel localmente e com Upstash falso. Usa o Chrome/Edge instalado via
 * `playwright-core` (sem baixar browsers). Sem navegador instalado, os testes
 * são marcados como skipped.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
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
  test('navegador (output ausente — rode npm run build)', { skip: true }, () => {});
}

const realTest = hasOutput ? test : test.skip;

let fake;
let emulator;
let baseUrl;
let browser;
let browserSkipReason = '';

const browserCandidates = () =>
  [
    process.env.BROWSER_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);

const storeEnv = (upstash) => ({
  MY_TEAMS_UPSTASH_REDIS_REST_URL: upstash.urlFor('my-teams'),
  MY_TEAMS_UPSTASH_REDIS_REST_TOKEN: upstash.tokenFor('my-teams'),
  CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL: upstash.urlFor('channel-teams'),
  CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN: upstash.tokenFor('channel-teams'),
  TOP_TEAMS_UPSTASH_REDIS_REST_URL: upstash.urlFor('top-teams'),
  TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN: upstash.tokenFor('top-teams'),
  TOP_TEAMS_SEED_SECRET: 'seed-top',
  CRON_SECRET: 'cron-shared',
  UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:9/stale',
  UPSTASH_REDIS_REST_TOKEN: 'stale-token',
  SEED_SECRET: 'seed-stale',
});

const setJson = (db, key, value) => {
  fake.store(db).values.set(key, { value: JSON.stringify(value) });
};
const getJson = (db, key) => {
  const entry = fake.store(db).values.get(key);
  return entry ? JSON.parse(entry.value) : undefined;
};

const thumbnail =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='9'%3E%3Crect width='16' height='9' fill='%231e293b'/%3E%3C/svg%3E";

const channelFixture = {
  id: 'UCbrowser',
  name: 'Criador Browser',
  handle: '@criador',
  url: 'https://www.youtube.com/@criador',
  addedAt: '2026-12-01T00:00:00.000Z',
};

const teamFixture = {
  id: 'vidBrowser#paste',
  videoId: 'vidBrowser',
  videoTitle: 'Time do Vídeo Browser',
  videoUrl: 'https://www.youtube.com/watch?v=vidBrowser',
  thumbnailUrl: thumbnail,
  channelName: 'Criador Browser',
  channelId: 'UCbrowser',
  publishedAt: '2026-12-12T12:00:00.000Z',
  pokepasteId: 'paste',
  team: [
    {
      name: 'Pikachu',
      item: 'Light Ball',
      ability: 'Static',
      moves: ['Thunderbolt', 'Protect'],
      evs: { hp: 0, atk: 0, def: 0, spa: 252, spd: 4, spe: 252 },
      nature: 'Timid',
    },
  ],
  extractedAt: '2026-12-12T12:05:00.000Z',
};

/** Registra uma conta via API; o cookie fica no contexto (compartilhado com a página). */
async function registerInContext(context, slug, username, password = 'senha-teste-123') {
  const res = await context.request.post(`${baseUrl}/api/${slug}/auth/register`, {
    data: { username, password },
  });
  assert.equal(res.status(), 201, `${slug}: registro de ${username}`);
}

/** Instrumenta a página: coleta chamadas /api/ e erros de runtime. */
function trackPage(page) {
  const apiRequests = [];
  const apiResponses = [];
  const pageErrors = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) {
      apiRequests.push({ path: url.pathname, method: request.method() });
    }
  });
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/')) {
      apiResponses.push({
        path: url.pathname,
        method: response.request().method(),
        status: response.status(),
      });
    }
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  return {
    apiRequests,
    apiResponses,
    pageErrors,
    assertOnlySiteApi(slug) {
      assert.ok(
        apiRequests.length > 0,
        `${slug}: deveria ter chamado ao menos uma API`,
      );
      for (const request of apiRequests) {
        assert.ok(
          request.path.startsWith(`/api/${slug}/`),
          `${slug}: chamada fora do namespace: ${request.method} ${request.path}`,
        );
      }
    },
    assertApiOk() {
      assert.ok(apiResponses.length > 0);
      for (const response of apiResponses) {
        assert.equal(
          response.status,
          200,
          `${response.method} ${response.path} deveria responder 200`,
        );
      }
    },
  };
}

before(async () => {
  if (!hasOutput) return;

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

  // Dados do channel-teams para a interface ter o que renderizar.
  setJson('channel-teams', 'vgc_new_channels', [channelFixture]);
  setJson('channel-teams', 'vgc_new_teams', [teamFixture]);
  setJson('channel-teams', 'vgc_new_favorites', []);
  setJson('channel-teams', 'vgc_new_meta', { lastSyncAt: '2026-12-15T06:00:00.000Z' });

  // Bootstrap do top-teams pela própria API e marca o payload como recém
  // sincronizado, para o frontend não disparar POST /sync (que sairia à rede).
  const boot = await fetch(`${baseUrl}/api/top-teams/events`);
  assert.equal(boot.status, 200);
  const topKey = 'vgc-top-teams:v1:payload';
  const stored = getJson('top-teams', topKey);
  assert.ok(Array.isArray(stored.events) && stored.events.length > 0);
  stored.syncedAt = new Date().toISOString();
  setJson('top-teams', topKey, stored);

  let executablePath = null;
  for (const candidate of browserCandidates()) {
    if (existsSync(candidate)) {
      executablePath = candidate;
      break;
    }
  }
  if (!executablePath) {
    browserSkipReason = 'Nenhum Chrome/Edge instalado para o teste de navegador.';
    return;
  }
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ executablePath, headless: true });
  } catch (error) {
    browserSkipReason = `Falha ao iniciar o navegador: ${error.message}`;
  }
});

after(async () => {
  if (browser) await browser.close();
  if (emulator) await emulator.close();
  if (fake) await fake.close();
});

realTest('landing do Hub abre no navegador e os cards navegam para cada app', async (t) => {
  if (!browser) return t.skip(browserSkipReason);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    assert.match(await page.title(), /VGC Project Hub/);
    for (const slug of ['my-teams', 'channel-teams', 'top-teams']) {
      await page.locator(`a[href="/${slug}/"]`).first().waitFor({ state: 'visible' });
    }

    // Card do channel-teams leva ao app publicado no mesmo domínio.
    await Promise.all([
      page.waitForURL('**/channel-teams/'),
      page.locator('a[href="/channel-teams/"]').first().click(),
    ]);
    assert.match(await page.title(), /VGC Channel Teams/);
    // channel-teams guarda dados pessoais: sem login, mostra a tela de acesso.
    await page.getByText('Entre para acessar seus dados.').waitFor();

    // Card do top-teams.
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    await Promise.all([
      page.waitForURL('**/top-teams/'),
      page.locator('a[href="/top-teams/"]').first().click(),
    ]);
    assert.match(await page.title(), /VGC Top Teams/);
  } finally {
    await context.close();
  }
});

realTest('meus-times: tela de login aparece sem sessão', async (t) => {
  if (!browser) return t.skip(browserSkipReason);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${baseUrl}/my-teams/`, { waitUntil: 'networkidle' });
    await page.getByText('Entre para acessar seus dados.').waitFor();
    await page.getByRole('button', { name: 'Criar conta' }).first().waitFor();
    assert.equal(await page.title(), 'VGC My Teams');
  } finally {
    await context.close();
  }
});

realTest('my-teams logado renderiza no navegador e só chama APIs /api/my-teams/', async (t) => {
  if (!browser) return t.skip(browserSkipReason);
  const context = await browser.newContext();
  await registerInContext(context, 'my-teams', 'mauricegss');
  const page = await context.newPage();
  const tracker = trackPage(page);
  try {
    const [teamsResponse] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/my-teams/teams',
      ),
      page.goto(`${baseUrl}/my-teams/`),
    ]);
    assert.equal(teamsResponse.status(), 200);
    await page.waitForLoadState('networkidle');

    assert.equal(await page.title(), 'VGC My Teams');
    const text = await page.locator('#root').innerText();
    assert.ok(text.length > 20, 'app deveria renderizar conteúdo');
    assert.ok(text.includes('Banco de Times'), 'título da coluna de times');
    assert.ok(text.includes('@mauricegss'), 'menu da conta no cabeçalho');
    // O app usa base /my-teams/ para seus assets.
    const scripts = await page.locator('script[src]').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('src')),
    );
    for (const src of scripts) {
      assert.ok(
        src.startsWith('/my-teams/'),
        `script deveria estar sob /my-teams/: ${src}`,
      );
    }
    tracker.assertOnlySiteApi('my-teams');
    tracker.assertApiOk();
    assert.deepEqual(tracker.pageErrors, []);
  } finally {
    await context.close();
  }
});

realTest('channel-teams renderiza dados do Redis e favoritar/desfavoritar funciona ponta a ponta', async (t) => {
  if (!browser) return t.skip(browserSkipReason);
  const context = await browser.newContext();
  await registerInContext(context, 'channel-teams', 'mauricegss');
  const page = await context.newPage();
  const tracker = trackPage(page);
  try {
    await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/channel-teams/teams',
      ),
      page.goto(`${baseUrl}/channel-teams/`),
    ]);
    await page.getByText('Time do Vídeo Browser').first().waitFor();
    await page.getByText('Criador Browser').first().waitFor();
    assert.match(await page.title(), /VGC Channel Teams/);

    tracker.assertOnlySiteApi('channel-teams');

    // Favoritar pelo botão da lista: POST /api/channel-teams/favorites.
    const favButton = page.locator('button[title="Favoritar time"]').first();
    const [favResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/channel-teams/favorites' &&
          response.request().method() === 'POST',
      ),
      favButton.click(),
    ]);
    assert.equal(favResponse.status(), 200);
    await page.locator('button[title="Remover dos favoritos"]').first().waitFor();
    const favorites = getJson('channel-teams', 'vgc_channel:mauricegss:favorites');
    assert.deepEqual(favorites.map((team) => team.id), [teamFixture.id]);

    // Remover dos favoritos: DELETE /api/channel-teams/favorites?id=...
    const unfavButton = page.locator('button[title="Remover dos favoritos"]').first();
    const [unfavResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/channel-teams/favorites' &&
          response.request().method() === 'DELETE',
      ),
      unfavButton.click(),
    ]);
    assert.equal(unfavResponse.status(), 200);
    await page.waitForFunction(
      () => !document.querySelector('button[title="Remover dos favoritos"]'),
    );
    assert.deepEqual(getJson('channel-teams', 'vgc_channel:mauricegss:favorites'), []);

    tracker.assertOnlySiteApi('channel-teams');
    tracker.assertApiOk();
    assert.deepEqual(tracker.pageErrors, []);
  } finally {
    await context.close();
  }
});

realTest('top-teams renderiza o seed, não dispara sync com dados frescos e funciona em deep link', async (t) => {
  if (!browser) return t.skip(browserSkipReason);
  const context = await browser.newContext();
  const page = await context.newPage();
  const tracker = trackPage(page);
  try {
    const [eventsResponse] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/top-teams/events',
      ),
      page.goto(`${baseUrl}/top-teams/`),
    ]);
    assert.equal(eventsResponse.status(), 200);
    await page.getByText('Las Vegas').first().waitFor();
    assert.match(await page.title(), /VGC Top Teams/);
    // Dados frescos: o frontend não pode chamar POST /sync automaticamente.
    await page.waitForTimeout(500);
    assert.ok(
      !tracker.apiRequests.some(
        (request) => request.method === 'POST' && request.path.endsWith('/sync'),
      ),
      'não deveria disparar sync automático com syncedAt recente',
    );
    const payload = getJson('top-teams', 'vgc-top-teams:v1:payload');
    assert.ok(payload.events.length > 0);

    // Deep link/refresh: /top-teams/<rota> devolve o app (fallback SPA) e ele abre.
    const [deepResponse] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/top-teams/events',
      ),
      page.goto(`${baseUrl}/top-teams/rota-profunda/1`),
    ]);
    assert.equal(deepResponse.status(), 200);
    await page.getByText('Las Vegas').first().waitFor();
    assert.match(await page.title(), /VGC Top Teams/);

    tracker.assertOnlySiteApi('top-teams');
    tracker.assertApiOk();
    assert.deepEqual(tracker.pageErrors, []);
  } finally {
    await context.close();
  }
});
