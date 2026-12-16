import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadRegistry, normalizeRegistry } from '../../scripts/lib/registry.mjs';
import {
  managedEnvNames,
  computeSiteEnv,
  buildEnvBanner,
} from '../../scripts/lib/env.mjs';
import { ROOT } from '../helpers/fixtures.mjs';

function runBanner(banner, env) {
  const fakeProcess = { env: { ...env } };
  // O banner referencia apenas `process.env`; passamos um processo falso.
  new Function('process', banner)(fakeProcess);
  return fakeProcess.env;
}

const liveSite = (slug, env, extra = {}) => ({
  slug,
  status: 'live',
  title: slug,
  repo: `https://github.com/example/${slug}`,
  env,
  ...extra,
});

test('managedEnvNames inclui fallbacks KV, provides, shares e isolates', () => {
  const registry = normalizeRegistry({
    sites: [
      liveSite('a', {
        provide: ['UPSTASH_REDIS_REST_URL', 'SEED_SECRET'],
        share: ['CRON_SECRET'],
        isolate: ['EXTRA_SECRET'],
      }),
      liveSite('b', { provide: ['UPSTASH_REDIS_REST_TOKEN'] }),
      { slug: 'soon', status: 'soon', title: 'Soon' },
    ],
  });
  const names = managedEnvNames(registry);
  assert.ok(names.includes('KV_REST_API_URL'));
  assert.ok(names.includes('KV_REST_API_TOKEN'));
  assert.ok(names.includes('KV_URL'));
  assert.ok(names.includes('UPSTASH_REDIS_REST_URL'));
  assert.ok(names.includes('UPSTASH_REDIS_REST_TOKEN'));
  assert.ok(names.includes('SEED_SECRET'));
  assert.ok(names.includes('CRON_SECRET'));
  assert.ok(names.includes('EXTRA_SECRET'));
  const withAlias = normalizeRegistry({
    sites: [liveSite('c', { provide: ['UPSTASH_REDIS_REST_URL'], aliases: { UPSTASH_REDIS_REST_URL: ['LEGACY_REDIS'] } })],
  });
  assert.ok(managedEnvNames(withAlias).includes('LEGACY_REDIS'));
});

test('computeSiteEnv dos três apps reais usa prefixos e shares corretos', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const bySlug = Object.fromEntries(registry.sites.map((site) => [site.slug, site]));

  const my = computeSiteEnv(bySlug['my-teams'], registry);
  assert.equal(my.prefix, 'MY_TEAMS_');
  assert.deepEqual(
    my.provide.map((entry) => [entry.name, entry.envVar]),
    [
      ['UPSTASH_REDIS_REST_URL', 'MY_TEAMS_UPSTASH_REDIS_REST_URL'],
      ['UPSTASH_REDIS_REST_TOKEN', 'MY_TEAMS_UPSTASH_REDIS_REST_TOKEN'],
    ],
  );
  assert.deepEqual(my.share, []);
  assert.deepEqual(my.foreignPrefixes.sort(), ['CHANNEL_TEAMS_', 'TOP_TEAMS_']);
  assert.ok(my.remove.includes('UPSTASH_REDIS_REST_URL'));
  assert.ok(my.remove.includes('KV_REST_API_URL'));
  assert.ok(my.remove.includes('CRON_SECRET'));
  assert.ok(my.remove.includes('SEED_SECRET'));

  const channel = computeSiteEnv(bySlug['channel-teams'], registry);
  assert.equal(channel.prefix, 'CHANNEL_TEAMS_');
  assert.ok(channel.provide.some((entry) => entry.envVar === 'CHANNEL_TEAMS_DEBUG_FRAMES'));
  assert.deepEqual(channel.share, ['CRON_SECRET']);
  assert.ok(!channel.remove.includes('CRON_SECRET'), 'CRON_SECRET compartilhado não deve ser removido');
  assert.ok(channel.remove.includes('SEED_SECRET'));
  assert.ok(channel.remove.includes('DEBUG_FRAMES'));

  const top = computeSiteEnv(bySlug['top-teams'], registry);
  assert.equal(top.prefix, 'TOP_TEAMS_');
  assert.ok(top.provide.some((entry) => entry.envVar === 'TOP_TEAMS_SEED_SECRET'));
  assert.deepEqual(top.share, ['CRON_SECRET']);
  assert.ok(!top.remove.includes('CRON_SECRET'));
  // SEED_SECRET é canônico: o valor antigo é removido e republicado a partir do prefixo.
  assert.ok(top.remove.includes('SEED_SECRET'));
});

test('banner isola o ambiente do my-teams (nenhum segredo de outro app vaza)', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const site = registry.sites.find((item) => item.slug === 'my-teams');
  const banner = buildEnvBanner(computeSiteEnv(site, registry));

  assert.ok(banner.includes('process.env[source]'));
  assert.ok(!banner.includes('process.env[prefix + name]'));

  const env = runBanner(banner, {
    UPSTASH_REDIS_REST_URL: 'https://stale.example',
    UPSTASH_REDIS_REST_TOKEN: 'stale-token',
    KV_REST_API_URL: 'https://kv.example',
    KV_REST_API_TOKEN: 'kv-token',
    SEED_SECRET: 'seed-leak',
    CRON_SECRET: 'cron-shared',
    MY_TEAMS_UPSTASH_REDIS_REST_URL: 'https://my.example',
    MY_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'my-token',
    CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL: 'https://channel.example',
    CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'channel-token',
    TOP_TEAMS_UPSTASH_REDIS_REST_URL: 'https://top.example',
    TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'top-token',
    TOP_TEAMS_SEED_SECRET: 'top-seed',
    DEBUG_FRAMES: '1',
    PATH: '/usr/bin',
  });

  assert.equal(env.UPSTASH_REDIS_REST_URL, 'https://my.example');
  assert.equal(env.UPSTASH_REDIS_REST_TOKEN, 'my-token');
  for (const forbidden of [
    'KV_REST_API_URL',
    'KV_REST_API_TOKEN',
    'SEED_SECRET',
    'CRON_SECRET',
    'DEBUG_FRAMES',
    'MY_TEAMS_UPSTASH_REDIS_REST_URL',
    'MY_TEAMS_UPSTASH_REDIS_REST_TOKEN',
    'CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL',
    'CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN',
    'TOP_TEAMS_UPSTASH_REDIS_REST_URL',
    'TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN',
    'TOP_TEAMS_SEED_SECRET',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(env, forbidden), false, `${forbidden} deveria sumir`);
  }
  assert.equal(env.PATH, '/usr/bin');
});

test('banner preserva CRON_SECRET para apps com share e publica SEED_SECRET do top-teams', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const bySlug = Object.fromEntries(registry.sites.map((site) => [site.slug, site]));
  const base = {
    UPSTASH_REDIS_REST_URL: 'https://stale.example',
    CRON_SECRET: 'cron-shared',
    SEED_SECRET: 'seed-stale',
    CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL: 'https://channel.example',
    CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'channel-token',
    CHANNEL_TEAMS_DEBUG_FRAMES: '1',
    TOP_TEAMS_UPSTASH_REDIS_REST_URL: 'https://top.example',
    TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'top-token',
    TOP_TEAMS_SEED_SECRET: 'seed-top',
    MY_TEAMS_UPSTASH_REDIS_REST_URL: 'https://my.example',
    MY_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'my-token',
  };

  const channelEnv = runBanner(
    buildEnvBanner(computeSiteEnv(bySlug['channel-teams'], registry)),
    base,
  );
  assert.equal(channelEnv.UPSTASH_REDIS_REST_URL, 'https://channel.example');
  assert.equal(channelEnv.UPSTASH_REDIS_REST_TOKEN, 'channel-token');
  assert.equal(channelEnv.DEBUG_FRAMES, '1');
  assert.equal(channelEnv.CRON_SECRET, 'cron-shared');
  assert.equal(channelEnv.SEED_SECRET, undefined);
  assert.equal(channelEnv.TOP_TEAMS_SEED_SECRET, undefined);
  assert.equal(channelEnv.MY_TEAMS_UPSTASH_REDIS_REST_TOKEN, undefined);

  const topEnv = runBanner(buildEnvBanner(computeSiteEnv(bySlug['top-teams'], registry)), base);
  assert.equal(topEnv.UPSTASH_REDIS_REST_URL, 'https://top.example');
  assert.equal(topEnv.UPSTASH_REDIS_REST_TOKEN, 'top-token');
  assert.equal(topEnv.SEED_SECRET, 'seed-top');
  assert.equal(topEnv.CRON_SECRET, 'cron-shared');
  assert.equal(topEnv.DEBUG_FRAMES, undefined);
  assert.equal(topEnv.CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL, undefined);
});

test('sem variável prefixada o app fica sem valor canônico (nunca herda o de outro app)', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const site = registry.sites.find((item) => item.slug === 'top-teams');
  const env = runBanner(buildEnvBanner(computeSiteEnv(site, registry)), {
    UPSTASH_REDIS_REST_URL: 'https://stale.example',
    UPSTASH_REDIS_REST_TOKEN: 'stale-token',
    CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL: 'https://channel.example',
    CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'channel-token',
    CRON_SECRET: 'cron-shared',
  });
  assert.equal(env.UPSTASH_REDIS_REST_URL, undefined);
  assert.equal(env.UPSTASH_REDIS_REST_TOKEN, undefined);
  assert.equal(env.SEED_SECRET, undefined);
  assert.equal(env.CRON_SECRET, 'cron-shared');
  assert.equal(env.CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL, undefined);
});

test('aliases do Marketplace: usa fallback KV_REST_API_* sem prefixo quando não há credencial dedicada', async () => {
  const registry = await loadRegistry(path.join(ROOT, 'hub.config.mjs'));
  const bySlug = Object.fromEntries(registry.sites.map((site) => [site.slug, site]));

  // my-teams: sem MY_TEAMS_UPSTASH_* nem MY_TEAMS_KV_*, cai no KV_REST_API_* legado.
  const myEnv = runBanner(buildEnvBanner(computeSiteEnv(bySlug['my-teams'], registry)), {
    UPSTASH_REDIS_REST_URL: 'https://stale.example',
    UPSTASH_REDIS_REST_TOKEN: 'stale-token',
    KV_REST_API_URL: 'https://kv-real.example',
    KV_REST_API_TOKEN: 'kv-token',
    KV_REST_API_READ_ONLY_TOKEN: 'kv-readonly',
    KV_URL: 'redis://kv',
    REDIS_URL: 'redis://kv',
    PATH: '/usr/bin',
  });
  assert.equal(myEnv.UPSTASH_REDIS_REST_URL, 'https://kv-real.example');
  assert.equal(myEnv.UPSTASH_REDIS_REST_TOKEN, 'kv-token');
  for (const forbidden of [
    'KV_REST_API_URL',
    'KV_REST_API_TOKEN',
    'KV_REST_API_READ_ONLY_TOKEN',
    'KV_URL',
    'REDIS_URL',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(myEnv, forbidden), false, `${forbidden} deveria sumir`);
  }

  // channel-teams: recurso com prefixo CHANNEL_TEAMS_KV_REST_API_* tem prioridade
  // sobre o fallback não prefixado; top-teams não enxerga as variáveis do channel.
  const sources = {
    KV_REST_API_URL: 'https://shared.example',
    KV_REST_API_TOKEN: 'shared-token',
    CHANNEL_TEAMS_KV_REST_API_URL: 'https://channel-managed.example',
    CHANNEL_TEAMS_KV_REST_API_TOKEN: 'channel-managed-token',
  };
  const channelEnv = runBanner(buildEnvBanner(computeSiteEnv(bySlug['channel-teams'], registry)), sources);
  assert.equal(channelEnv.UPSTASH_REDIS_REST_URL, 'https://channel-managed.example');
  assert.equal(channelEnv.UPSTASH_REDIS_REST_TOKEN, 'channel-managed-token');

  const topEnv = runBanner(buildEnvBanner(computeSiteEnv(bySlug['top-teams'], registry)), sources);
  assert.equal(topEnv.UPSTASH_REDIS_REST_URL, 'https://shared.example');
  assert.equal(topEnv.UPSTASH_REDIS_REST_TOKEN, 'shared-token');
  for (const forbidden of ['CHANNEL_TEAMS_KV_REST_API_URL', 'CHANNEL_TEAMS_KV_REST_API_TOKEN']) {
    assert.equal(Object.prototype.hasOwnProperty.call(topEnv, forbidden), false, `${forbidden} deveria sumir`);
  }

  // Credencial prefixada dedicada (prioridade máxima) vence o alias gerenciado.
  const dedicatedEnv = runBanner(buildEnvBanner(computeSiteEnv(bySlug['top-teams'], registry)), {
    ...sources,
    TOP_TEAMS_UPSTASH_REDIS_REST_URL: 'https://top-dedicated.example',
    TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN: 'top-dedicated-token',
  });
  assert.equal(dedicatedEnv.UPSTASH_REDIS_REST_URL, 'https://top-dedicated.example');
  assert.equal(dedicatedEnv.UPSTASH_REDIS_REST_TOKEN, 'top-dedicated-token');
});

test('aliases: validação exige nome em provide, formato de variável e rejeita auto-alias', () => {
  const site = (env) => liveSite('a', env);
  assert.throws(
    () => normalizeRegistry({ sites: [site({ provide: ['SEED_SECRET'], aliases: { OUTRO: ['X'] } })] }),
    /precisa estar em env\.provide/,
  );
  assert.throws(
    () => normalizeRegistry({ sites: [site({ provide: ['SEED_SECRET'], aliases: { SEED_SECRET: ['minusculo'] } })] }),
    /alias de ambiente inválido/,
  );
  assert.throws(
    () => normalizeRegistry({ sites: [site({ provide: ['SEED_SECRET'], aliases: { SEED_SECRET: ['SEED_SECRET'] } })] }),
    /próprio nome canônico/,
  );

  const registry = normalizeRegistry({
    sites: [site({ provide: ['SEED_SECRET'], aliases: { SEED_SECRET: ['LEGACY_SEED'] } })],
  });
  assert.deepEqual(registry.sites[0].env.aliases, { SEED_SECRET: ['LEGACY_SEED'] });
  assert.ok(managedEnvNames(registry).includes('LEGACY_SEED'));
  const env = runBanner(buildEnvBanner(computeSiteEnv(registry.sites[0], registry)), {
    LEGACY_SEED: 'via-alias',
    A_SEED_SECRET: '',
  });
  assert.equal(env.SEED_SECRET, 'via-alias');
  assert.equal(env.LEGACY_SEED, undefined);
});

test('provide e share simultâneos para o mesmo nome são rejeitados; env.isolate é removido', () => {
  const registry = normalizeRegistry({
    sites: [
      liveSite('a', {
        provide: ['UPSTASH_REDIS_REST_URL'],
        share: ['UPSTASH_REDIS_REST_URL'],
      }),
    ],
  });
  assert.throws(() => computeSiteEnv(registry.sites[0], registry), /provide e share/);

  const isolated = normalizeRegistry({
    sites: [
      liveSite('a', {
        provide: ['UPSTASH_REDIS_REST_URL'],
        isolate: ['SECRET_X'],
      }),
    ],
  });
  const siteEnv = computeSiteEnv(isolated.sites[0], isolated);
  assert.ok(siteEnv.remove.includes('SECRET_X'));
  const env = runBanner(buildEnvBanner(siteEnv), {
    SECRET_X: 'should-go',
    A_UPSTASH_REDIS_REST_URL: 'https://a.example',
  });
  assert.equal(env.SECRET_X, undefined);
  assert.equal(env.UPSTASH_REDIS_REST_URL, 'https://a.example');
});
