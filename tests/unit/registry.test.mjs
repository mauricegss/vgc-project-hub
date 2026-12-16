import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  loadRegistry,
  normalizeRegistry,
  repoSlug,
  envPrefixFor,
  assertHobbyCron,
  HOBBY_CRON_LIMITS,
} from '../../scripts/lib/registry.mjs';
import { ROOT } from '../helpers/fixtures.mjs';

const minimalConfig = (sites, extra = {}) => ({
  hub: { name: 'VGC Project Hub', tagline: 'Teste', version: '1.0.0' },
  sites,
  ...extra,
});

const liveSite = (slug, extra = {}) => ({
  slug,
  status: 'live',
  title: `Site ${slug}`,
  repo: `https://github.com/example/${slug}`,
  ...extra,
});

test('registro real do Hub: três sites live com identidades corretas', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  assert.equal(registry.hub.name, 'VGC Project Hub');
  assert.deepEqual(
    registry.sites.map((site) => site.slug),
    ['my-teams', 'channel-teams', 'top-teams'],
  );
  for (const site of registry.sites) assert.equal(site.status, 'live');

  const bySlug = Object.fromEntries(registry.sites.map((site) => [site.slug, site]));

  assert.equal(bySlug['my-teams'].repo, 'https://github.com/mauricegss/vgc-my-teams');
  assert.equal(bySlug['my-teams'].envPrefix, 'MY_TEAMS_');
  assert.deepEqual(bySlug['my-teams'].env.provide, [
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
  ]);
  assert.deepEqual(bySlug['my-teams'].crons, []);

  assert.equal(bySlug['channel-teams'].repo, 'https://github.com/mauricegss/vgc-channel-teams');
  assert.equal(bySlug['channel-teams'].envPrefix, 'CHANNEL_TEAMS_');
  assert.deepEqual(bySlug['channel-teams'].env.share, ['CRON_SECRET']);
  assert.equal(bySlug['channel-teams'].endpoints.sync.maxDuration, 300);
  assert.deepEqual(bySlug['channel-teams'].external, ['ffmpeg-static']);
  assert.equal(bySlug['channel-teams'].crons.length, 1);
  assert.equal(bySlug['channel-teams'].crons[0].path, '/api/channel-teams/sync');
  assert.equal(bySlug['channel-teams'].legacyPaths.length, 1);

  assert.equal(bySlug['top-teams'].repo, 'https://github.com/mauricegss/vgc-top-teams');
  assert.equal(bySlug['top-teams'].envPrefix, 'TOP_TEAMS_');
  assert.ok(bySlug['top-teams'].env.provide.includes('SEED_SECRET'));
  assert.deepEqual(bySlug['top-teams'].env.share, ['CRON_SECRET']);
  assert.equal(bySlug['top-teams'].crons.length, 1);
  assert.equal(bySlug['top-teams'].crons[0].path, '/api/top-teams/sync');

  const totalCrons = registry.sites.reduce((sum, site) => sum + site.crons.length, 0);
  assert.equal(totalCrons, 2);
  assert.ok(totalCrons <= HOBBY_CRON_LIMITS.maxCrons);
});

test('envPrefixFor e repoSlug normalizam entradas', () => {
  assert.equal(envPrefixFor('my-teams'), 'MY_TEAMS_');
  assert.equal(envPrefixFor('channel-teams'), 'CHANNEL_TEAMS_');
  assert.equal(envPrefixFor('top-teams'), 'TOP_TEAMS_');
  assert.equal(repoSlug('https://github.com/mauricegss/vgc-my-teams'), 'mauricegss/vgc-my-teams');
  assert.equal(repoSlug('https://github.com/mauricegss/vgc-my-teams.git'), 'mauricegss/vgc-my-teams');
  assert.equal(repoSlug('mauricegss/vgc-my-teams'), 'mauricegss/vgc-my-teams');
  assert.equal(repoSlug('git@github.com:owner/repo.git'), 'owner/repo');
  assert.equal(repoSlug('https://gitlab.com/owner/repo'), null);
  assert.equal(repoSlug(''), null);
});

test('normalizeRegistry preenche defaults e caminhos públicos', () => {
  const registry = normalizeRegistry(minimalConfig([liveSite('meu-app')]));
  const site = registry.sites[0];
  assert.equal(site.publicPath, '/meu-app/');
  assert.equal(site.apiBase, '/api/meu-app');
  assert.equal(site.branch, 'main');
  assert.equal(site.node, 'nodejs22.x');
  assert.equal(site.maxDuration, 60);
  assert.equal(site.repo, 'https://github.com/example/meu-app');
  assert.equal(site.install, 'auto');
});

test('site "soon" não exige repo e é aceito', () => {
  const registry = normalizeRegistry(
    minimalConfig([{ slug: 'em-breve', status: 'soon', title: 'Em breve', icon: 'spark' }]),
  );
  assert.equal(registry.sites[0].status, 'soon');
  assert.equal(registry.sites[0].repo, undefined);
});

test('rejeita slugs inválidos, duplicados e reservados', () => {
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('Slug_Maiusculo')])), /slug/i);
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('api')])), /reservado/i);
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('_hub')])), /slug/i);
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('meu-app'), liveSite('meu-app')])), /duplicado/i);
  assert.throws(() => normalizeRegistry(minimalConfig([])), /nenhum site/i);
});

test('rejeita site live sem repo, ícone/accent/status inválidos', () => {
  assert.throws(
    () => normalizeRegistry(minimalConfig([{ slug: 'sem-repo', status: 'live' }])),
    /precisa de "repo"/,
  );
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('x', { status: 'beta' })])), /status/i);
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('x', { icon: 'invalido' })])), /icon/i);
  assert.throws(() => normalizeRegistry(minimalConfig([liveSite('x', { accent: 'azul' })])), /accent/i);
});

test('rejeita nomes de env inválidos e publicEnv fora de VITE_', () => {
  assert.throws(
    () => normalizeRegistry(minimalConfig([liveSite('x', { env: { provide: ['minusculo'] } })])),
    /variável de ambiente inválido/i,
  );
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('x', { publicEnv: { SECRET_KEY: 'MY_TEAMS_SECRET' } })]),
      ),
    /VITE_/,
  );
  const ok = normalizeRegistry(
    minimalConfig([liveSite('x', { publicEnv: { VITE_API_URL: 'X_API_URL' } })]),
  );
  assert.deepEqual(ok.sites[0].publicEnv, { VITE_API_URL: 'X_API_URL' });
});

test('maxDuration respeita o teto do plano Hobby (300s)', () => {
  const ok = normalizeRegistry(
    minimalConfig([liveSite('x', { api: { endpoints: { sync: { maxDuration: 300 } } } })]),
  );
  assert.equal(ok.sites[0].endpoints.sync.maxDuration, 300);
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('x', { api: { endpoints: { sync: { maxDuration: 301 } } } })]),
      ),
    /maxDuration/,
  );
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('x', { api: { endpoints: { sync: { maxDuration: 0 } } } })]),
      ),
    /maxDuration/,
  );
});

test('crons: Hobby aceita no máximo 1x/dia e 2 crons por projeto', () => {
  assert.equal(assertHobbyCron('0 6 * * *'), '0 6 * * *');
  assert.equal(assertHobbyCron('30 23 * * 0'), '30 23 * * 0');
  for (const invalid of ['0 * * * *', '*/5 * * * *', '0 0,12 * * *', '0 6 * *', '60 6 * * *', '0 24 * * *']) {
    assert.throws(() => assertHobbyCron(invalid), /cron/i, `deveria rejeitar ${invalid}`);
  }

  const withCron = (slug, schedule = '0 6 * * *') =>
    liveSite(slug, { crons: [{ path: `/api/${slug}/sync`, schedule }] });
  assert.throws(
    () => normalizeRegistry(minimalConfig([withCron('a', '0 * * * *')])),
    /cron/i,
  );
  const two = normalizeRegistry(minimalConfig([withCron('a'), withCron('b')]));
  assert.equal(two.sites.reduce((sum, site) => sum + site.crons.length, 0), 2);
  assert.throws(
    () => normalizeRegistry(minimalConfig([withCron('a'), withCron('b'), withCron('c')])),
    /2 crons|Hobby/i,
  );
});

test('cron precisa estar dentro do namespace /api/<slug>/', () => {
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('a', { crons: [{ path: '/api/sync', schedule: '0 6 * * *' }] })]),
      ),
    /namespace/i,
  );
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('a', { crons: [{ path: '/api/b/sync', schedule: '0 6 * * *' }] })]),
      ),
    /namespace/i,
  );
});

test('legacyPaths valida regex, destino e duplicidade entre sites', () => {
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('a', { legacyPaths: [{ from: '^/x/(', to: '/a/$1' }] })]),
      ),
    /regex válida/i,
  );
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([liveSite('a', { legacyPaths: [{ from: '^/x$', to: 'a/x' }] })]),
      ),
    /começar com/i,
  );
  const legacy = [{ from: '^/frames/(.+)$', to: '/a/frames/$1' }];
  assert.throws(
    () =>
      normalizeRegistry(
        minimalConfig([
          liveSite('a', { legacyPaths: legacy }),
          liveSite('b', { legacyPaths: [{ from: '^/frames/(.+)$', to: '/b/frames/$1' }] }),
        ]),
      ),
    /mais de um site/i,
  );
  const ok = normalizeRegistry(minimalConfig([liveSite('a', { legacyPaths: legacy })]));
  assert.deepEqual(ok.sites[0].legacyPaths, legacy);
});
