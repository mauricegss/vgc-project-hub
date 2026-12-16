/**
 * Isolamento de variáveis de ambiente entre os apps.
 *
 * Na Vercel, todas as variáveis do projeto chegam a todas as funções. Os apps
 * originais leem nomes canônicos (UPSTASH_REDIS_REST_URL etc.). O Hub:
 *   1. guarda os valores no projeto com prefixo por app (`MY_TEAMS_...`);
 *   2. apaga do ambiente da função todos os nomes gerenciados pelo Hub
 *      (evita que um app leia o banco de outro ou um fallback KV global);
 *   3. copia `<PREFIXO>_<NOME>` (ou um alias declarado em `env.aliases`, para
 *      variáveis gerenciadas pelo Marketplace) -> `<NOME>` apenas para os
 *      nomes que aquele app declarou em `env.provide`.
 * Variáveis em `env.share` (ex.: CRON_SECRET) ficam intactas.
 */
import { KV_ISOLATION_DEFAULTS } from './registry.mjs';

/** Nomes gerenciados pelo Hub em todo o projeto. */
export function managedEnvNames(registry) {
  const names = new Set(KV_ISOLATION_DEFAULTS);
  for (const site of registry.sites) {
    if (site.status !== 'live') continue;
    for (const name of site.env.provide) names.add(name);
    for (const name of site.env.share) names.add(name);
    for (const name of site.env.isolate) names.add(name);
    for (const aliases of Object.values(site.env.aliases ?? {})) {
      for (const alias of aliases) names.add(alias);
    }
  }
  return [...names].sort();
}

/**
 * Mapa de ambiente de um site:
 *   provide: [{ name, envVar, fallbackEnvVars, sources }] nomes canônicos e de
 *            onde vêm (prefixo do app primeiro, depois aliases)
 *   share:   nomes compartilhados mantidos como estão
 *   remove:  nomes que devem ser apagados antes do mapa
 */
export function computeSiteEnv(site, registry) {
  if (site.status !== 'live') return { provide: [], share: [], remove: [] };
  const share = [...new Set(site.env.share ?? [])];
  const provideNames = [...new Set(site.env.provide ?? [])];
  const conflict = provideNames.find((name) => share.includes(name));
  if (conflict) {
    throw new Error(`[env] ${site.slug}: "${conflict}" está em provide e share ao mesmo tempo.`);
  }
  const provide = provideNames.map((name) => {
    const fallbackEnvVars = [...(site.env.aliases?.[name] ?? [])];
    const envVar = `${site.envPrefix}${name}`;
    return {
      name,
      envVar,
      fallbackEnvVars,
      sources: [envVar, ...fallbackEnvVars],
    };
  });
  const shared = new Set(share);
  const remove = managedEnvNames(registry).filter((name) => !shared.has(name));
  const foreignPrefixes = registry.sites
    .filter((other) => other.status === 'live' && other.slug !== site.slug)
    .map((other) => other.envPrefix);
  return { prefix: site.envPrefix, provide, share, remove, foreignPrefixes };
}

/**
 * Código injetado no topo (banner) de cada função. Referencia apenas nomes de
 * variáveis, nunca valores — os segredos continuam vindo do ambiente da Vercel.
 *
 * Ordem: captura os valores prefixados do próprio app, remove os nomes
 * canônicos (para nenhum fallback/valor antigo vazar), remove as variáveis
 * prefixadas (inclusive as de outros apps) e por fim publica os nomes
 * canônicos apenas com os valores do próprio app. Variáveis compartilhadas
 * (`env.share`) não entram em `remove` e permanecem intactas.
 */
export function buildEnvBanner(siteEnv) {
  const prefix = siteEnv.prefix ?? '';
  const provide = (siteEnv.provide ?? []).map((entry) => ({
    name: entry.name,
    sources: entry.sources ?? [`${prefix}${entry.name}`],
  }));
  const remove = siteEnv.remove ?? [];
  const foreignPrefixes = siteEnv.foreignPrefixes ?? [];
  return [
    '/* VGC Project Hub — isolamento de ambiente (gerado no build; não editar) */',
    '(() => {',
    `  const prefix = ${JSON.stringify(prefix)};`,
    `  const foreignPrefixes = ${JSON.stringify(foreignPrefixes)};`,
    `  const remove = ${JSON.stringify(remove)};`,
    `  const provide = ${JSON.stringify(provide)};`,
    '  const values = Object.create(null);',
    '  for (const item of provide) {',
    '    for (const source of item.sources) {',
    '      const value = process.env[source];',
    '      if (typeof value === "string" && value.length > 0) { values[item.name] = value; break; }',
    '    }',
    '  }',
    '  for (const name of remove) {',
    '    if (Object.prototype.hasOwnProperty.call(process.env, name)) delete process.env[name];',
    '  }',
    '  for (const key of Object.keys(process.env)) {',
    '    if (prefix && key.startsWith(prefix)) { delete process.env[key]; continue; }',
    '    if (foreignPrefixes.some((other) => other && key.startsWith(other))) delete process.env[key];',
    '  }',
    '  for (const item of provide) {',
    '    const name = item.name;',
    '    if (Object.prototype.hasOwnProperty.call(values, name)) process.env[name] = values[name];',
    '    else if (Object.prototype.hasOwnProperty.call(process.env, name)) delete process.env[name];',
    '  }',
    '})();',
  ].join('\n');
}
