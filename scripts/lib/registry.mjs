/**
 * Carregamento e validação do registro de sites (hub.config.mjs).
 * Tudo o que o build precisa saber sobre cada site está aqui — nada de
 * valores fixos espalhados pelo código.
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export const RESERVED_SLUGS = new Set([
  'api',
  '_hub',
  '_vercel',
  'assets',
  'index.html',
  '404.html',
  'hub-manifest.json',
  'favicon.ico',
  'robots.txt',
]);

/**
 * Fallbacks antigos do Vercel KV / Upstash que os apps leem sem prefixo.
 * O Hub apaga todos eles do ambiente das funções antes de aplicar o mapa
 * `<PREFIXO>_<NOME> -> <NOME>`, para que um app nunca leia o banco de outro.
 */
export const KV_ISOLATION_DEFAULTS = [
  'KV_REST_API_URL',
  'KV_REST_API_TOKEN',
  'KV_REST_API_READ_ONLY_TOKEN',
  'KV_URL',
  'REDIS_URL',
];

/** Limites do plano Vercel Hobby para crons. */
export const HOBBY_CRON_LIMITS = {
  maxCrons: 2,
  maxPerDay: 1,
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENV_RE = /^[A-Z][A-Z0-9_]*$/;
const ACCENT_RE = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/;
export const ICONS = ['shield', 'feed', 'trophy', 'spark', 'bolt', 'cube'];

/** "my-teams" -> "MY_TEAMS_" */
export function envPrefixFor(slug) {
  return slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_';
}

/** "owner/repo" ou URL do GitHub -> "owner/repo" (ou null se não for GitHub). */
export function repoSlug(repo) {
  if (!repo) return null;
  const cleaned = String(repo).trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const match = cleaned.match(/^(?:https?:\/\/|git@)?(?:www\.)?github\.com[/:]([^/]+\/[^/]+)$/i);
  if (match) return match[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) return cleaned;
  return null;
}

export function normalizeRepoUrl(repo) {
  if (!repo) return null;
  const value = String(repo).trim();
  if (/^(https?:\/\/|file:\/\/|ssh:\/\/|git@)/i.test(value)) return value;
  const gh = repoSlug(value);
  if (gh) return `https://github.com/${gh}.git`;
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(`[registro] ${message}`);
}

/**
 * Valida uma expressão cron contra o limite do plano Vercel Hobby:
 * no máximo 1 execução por dia. Retorna a expressão normalizada ou lança erro.
 */
export function assertHobbyCron(schedule) {
  assert(typeof schedule === 'string' && schedule.trim().length > 0, 'cron sem expressão.');
  const fields = schedule.trim().split(/\s+/);
  assert(
    fields.length === 5,
    `cron "${schedule}" inválido: use 5 campos (minuto hora dia mês dia-da-semana).`,
  );
  const [minute, hour] = fields;
  const single = (value) => /^\d+$/.test(value);
  const within = (value, max) => single(value) && Number(value) >= 0 && Number(value) <= max;
  assert(within(minute, 59), `cron "${schedule}": minuto deve ser um único valor (0-59).`);
  assert(within(hour, 23), `cron "${schedule}": hora deve ser um único valor (0-23).`);
  // Com minuto e hora fixos, roda no máximo 1x por dia (independente de dia/mês/semana).
  // O Vercel Hobby recusa expressões mais frequentes que 1x/dia no deploy.
  return fields.join(' ');
}

function normalizeSite(raw, defaults, index) {
  const where = `sites[${index}]${raw?.slug ? ` (${raw.slug})` : ''}`;
  assert(raw && typeof raw === 'object', `${where}: entrada inválida.`);
  const slug = String(raw.slug ?? '').trim();
  assert(SLUG_RE.test(slug), `${where}: slug "${slug}" inválido (use minúsculas, números e hífens).`);
  assert(!RESERVED_SLUGS.has(slug), `${where}: slug "${slug}" é reservado pelo Hub/Vercel.`);

  const status = raw.status ?? 'live';
  assert(['live', 'soon'].includes(status), `${where}: status "${status}" inválido (use "live" ou "soon").`);

  const site = {
    slug,
    status,
    title: String(raw.title ?? slug),
    tagline: String(raw.tagline ?? ''),
    description: String(raw.description ?? ''),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    accent: raw.accent ?? '#6b8cff',
    icon: raw.icon ?? 'spark',
    envPrefix: envPrefixFor(slug),
    publicPath: `/${slug}/`,
    apiBase: `/api/${slug}`,
    branch: raw.branch ?? defaults.branch,
  };
  assert(ACCENT_RE.test(site.accent), `${where}: accent "${site.accent}" inválido (use #rgb ou #rrggbb).`);
  assert(ICONS.includes(site.icon), `${where}: icon "${site.icon}" desconhecido (${ICONS.join(', ')}).`);

  if (status === 'soon') return site;

  const repo = normalizeRepoUrl(raw.repo);
  assert(repo, `${where}: site "live" precisa de "repo".`);
  const envProvide = raw.env?.provide ?? [];
  const envShare = raw.env?.share ?? [];
  const envIsolate = raw.env?.isolate ?? [];
  for (const name of [...envProvide, ...envShare, ...envIsolate]) {
    assert(ENV_RE.test(name), `${where}: nome de variável de ambiente inválido: "${name}".`);
  }

  // Fontes alternativas (aliases): o Upstash via Vercel Marketplace injeta
  // variáveis gerenciadas (sensíveis) com os nomes do provedor — KV_REST_API_*
  // sem prefixo no banco atual ou <PREFIXO>_KV_REST_API_* quando conectado com
  // prefixo. Elas são tentadas depois de <PREFIXO>_<NOME> e apagadas pelo
  // banner antes do app rodar.
  const envAliases = {};
  for (const [name, list] of Object.entries(raw.env?.aliases ?? {})) {
    assert(envProvide.includes(name), `${where}: env.aliases["${name}"] precisa estar em env.provide.`);
    assert(Array.isArray(list), `${where}: env.aliases["${name}"] deve ser uma lista de nomes de variáveis.`);
    envAliases[name] = [];
    for (const alias of list) {
      assert(typeof alias === 'string' && ENV_RE.test(alias), `${where}: alias de ambiente inválido: "${alias}".`);
      assert(alias !== name, `${where}: alias de "${name}" não pode ser o próprio nome canônico.`);
      if (!envAliases[name].includes(alias)) envAliases[name].push(alias);
    }
  }

  const install = raw.install ?? defaults.install;
  assert(['auto', 'ci', 'install'].includes(install), `${where}: install "${install}" inválido.`);

  const endpoints = {};
  for (const [name, cfg] of Object.entries(raw.api?.endpoints ?? {})) {
    const maxDuration = cfg?.maxDuration ?? defaults.maxDuration;
    assert(
      Number.isInteger(maxDuration) && maxDuration > 0 && maxDuration <= defaults.maxDurationCap,
      `${where}: maxDuration de "${name}" deve ser inteiro entre 1 e ${defaults.maxDurationCap} (limite Hobby).`,
    );
    endpoints[name] = { maxDuration };
  }

  const legacyPaths = (raw.legacyPaths ?? []).map((entry, i) => {
    assert(entry?.from && entry?.to, `${where}: legacyPaths[${i}] precisa de "from" e "to".`);
    try {
      new RegExp(entry.from);
    } catch {
      throw new Error(`${where}: legacyPaths[${i}].from não é uma regex válida: ${entry.from}`);
    }
    assert(entry.to.startsWith('/'), `${where}: legacyPaths[${i}].to deve começar com "/".`);
    return { from: entry.from, to: entry.to };
  });

  const crons = (raw.crons ?? []).map((cron, i) => {
    const schedule = assertHobbyCron(cron?.schedule);
    const cronPath = String(cron?.path ?? '');
    assert(
      cronPath.startsWith(`/api/${slug}/`) || cronPath === `/api/${slug}`,
      `${where}: crons[${i}].path "${cronPath}" precisa estar no namespace /api/${slug}/.`,
    );
    return { path: cronPath, schedule };
  });
  assert(
    crons.length <= HOBBY_CRON_LIMITS.maxCrons,
    `${where}: ${crons.length} crons excedem o limite de ${HOBBY_CRON_LIMITS.maxCrons} do plano Vercel Hobby.`,
  );

  const publicEnv = {};
  for (const [target, source] of Object.entries(raw.publicEnv ?? {})) {
    assert(ENV_RE.test(target) && target.startsWith('VITE_'), `${where}: publicEnv destino deve ser VITE_*: "${target}".`);
    assert(ENV_RE.test(source), `${where}: publicEnv origem inválida: "${source}".`);
    publicEnv[target] = source;
  }

  return {
    ...site,
    repo,
    repoSlug: repoSlug(repo),
    frontendDirs: raw.frontendDirs ?? defaults.frontendDirs,
    distDir: raw.distDir ?? defaults.distDir,
    apiDir: raw.apiDir ?? defaults.apiDir,
    buildArgs: raw.buildArgs ?? defaults.buildArgs,
    buildCommand: raw.buildCommand ?? null,
    install,
    external: (raw.external ?? []).map(String),
    env: { provide: envProvide, share: envShare, isolate: envIsolate, aliases: envAliases },
    publicEnv,
    endpoints,
    crons,
    legacyPaths,
    node: raw.node ?? defaults.node,
    maxDuration: endpoints.__default?.maxDuration ?? defaults.maxDuration,
  };
}

/** Normaliza e valida o registro completo. */
export function normalizeRegistry(config) {
  assert(config && typeof config === 'object', 'hub.config.mjs precisa exportar um objeto.');
  const defaults = {
    branch: 'main',
    node: 'nodejs22.x',
    maxDuration: 60,
    maxDurationCap: 300,
    frontendDirs: ['src'],
    distDir: 'dist',
    apiDir: 'api',
    install: 'auto',
    buildArgs: ['--base={base}'],
    ...(config.defaults ?? {}),
  };
  const hub = {
    name: 'VGC Project Hub',
    tagline: '',
    description: '',
    version: '1.0.0',
    ...(config.hub ?? {}),
  };
  const rawSites = Array.isArray(config.sites) ? config.sites : [];
  const sites = rawSites.map((raw, i) => normalizeSite(raw, defaults, i));

  assert(sites.length > 0, 'nenhum site registrado.');
  const seen = new Set();
  for (const site of sites) {
    assert(!seen.has(site.slug), `slug duplicado: "${site.slug}".`);
    seen.add(site.slug);
  }
  const legacy = new Map();
  for (const site of sites) {
    for (const entry of site.legacyPaths ?? []) {
      assert(!legacy.has(entry.from), `legacyPaths "${entry.from}" declarado por mais de um site.`);
      legacy.set(entry.from, site.slug);
    }
  }
  const totalCrons = sites.reduce((sum, site) => sum + (site.crons?.length ?? 0), 0);
  assert(
    totalCrons <= HOBBY_CRON_LIMITS.maxCrons,
    `o projeto tem ${totalCrons} crons; o plano Vercel Hobby permite no máximo ${HOBBY_CRON_LIMITS.maxCrons}.`,
  );
  return { hub, defaults, sites };
}

export async function loadRegistry(registryPath) {
  const abs = path.resolve(registryPath);
  const url = `${pathToFileURL(abs).href}?t=${Date.now()}`;
  const mod = await import(url);
  return normalizeRegistry(mod.default ?? mod.registry ?? mod);
}

export const liveSites = (registry) => registry.sites.filter((site) => site.status === 'live');
