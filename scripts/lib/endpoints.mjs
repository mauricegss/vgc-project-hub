/**
 * Descoberta dos endpoints de API de cada app (`<apiDir>/**`).
 * O layout original é preservado; os endpoints de cada app são expostos em
 * `/api/<slug>/<caminho>` e atendidos por uma única função roteadora
 * `.vercel/output/functions/api/<slug>/__router.func` (o limite do plano
 * Hobby é de 12 funções serverless por deployment).
 */
import path from 'node:path';
import { listFilesRecursive, pathExists, escapeRegExp } from './fs.mjs';

/** Função interna compartilhada por todos os endpoints de um app. */
export const ROUTER_SEGMENT = '__router';
/** Query interna que identifica o endpoint original dentro do roteador. */
export const ROUTER_QUERY_PARAM = '__vgc_route';

/** Token URL-safe e determinístico para um `endpoint.key`. */
export function routeTokenForEndpointKey(key) {
  return Buffer.from(key, 'utf8').toString('base64url');
}

export function routerRelDir(slug) {
  return `functions/api/${slug}/${ROUTER_SEGMENT}.func`;
}

const API_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const PARAM_RE = /^\[(\.\.\.)?([A-Za-z_][A-Za-z0-9_]*)\]$/;

function parseSegments(relNoExt, site) {
  const rawSegments = relNoExt ? relNoExt.split('/') : [];
  if (rawSegments.at(-1) === 'index') rawSegments.pop();
  const segments = rawSegments.map((raw) => {
    const param = raw.match(PARAM_RE);
    if (param) {
      if (param[1]) {
        throw new Error(`[api] ${site.slug}: segmento catch-all "${raw}" não é suportado.`);
      }
      return { type: 'param', raw, name: param[2] };
    }
    if (/[[\]:*]/.test(raw)) {
      throw new Error(`[api] ${site.slug}: segmento de rota inválido "${raw}".`);
    }
    return { type: 'static', raw };
  });
  const params = segments.filter((s) => s.type === 'param').map((s) => s.name);
  if (new Set(params).size !== params.length) {
    throw new Error(`[api] ${site.slug}: nomes de parâmetro repetidos em "${relNoExt}".`);
  }
  return { segments, params };
}

/** Gera `src`/`dest` de rota Vercel (rewrite) para um endpoint. */
export function routeForEndpoint(slug, segments) {
  const parts = [];
  const paramNames = [];
  for (const seg of segments) {
    if (seg.type === 'param') {
      parts.push(`/(?<${seg.name}>[^/]+)`);
      paramNames.push(seg.name);
    } else {
      parts.push(`/${escapeRegExp(seg.raw)}`);
    }
  }
  const key = segments.map((s) => s.raw).join('/') || 'index';
  const src = `^/api/${escapeRegExp(slug)}${parts.join('')}/?$`;
  const routerDest = `/api/${slug}/${ROUTER_SEGMENT}?${ROUTER_QUERY_PARAM}=${routeTokenForEndpointKey(key)}`;
  const dest =
    paramNames.length > 0
      ? `${routerDest}&${paramNames.map((name) => `${name}=$${name}`).join('&')}`
      : routerDest;
  return { src, dest, dynamic: paramNames.length > 0 };
}

function maxDurationFor(site, key, segments) {
  const last = segments.length > 0 ? segments.at(-1).raw : 'index';
  const entry =
    site.endpoints?.[key] ??
    site.endpoints?.[last] ??
    site.endpoints?.__default;
  return entry?.maxDuration ?? site.maxDuration ?? 60;
}

export async function discoverEndpoints(siteDir, site, { log = () => {} } = {}) {
  const apiRoot = path.join(siteDir, site.apiDir ?? 'api');
  if (!(await pathExists(apiRoot))) {
    log(`[api] ${site.slug}: diretório "${site.apiDir ?? 'api'}" não encontrado; nenhum endpoint.`);
    return [];
  }

  const files = await listFilesRecursive(apiRoot);
  const endpoints = [];
  for (const rel of files) {
    const base = path.posix.basename(rel);
    if (!API_EXTENSIONS.test(rel)) continue;
    if (/\.d\.ts$/.test(rel)) continue;
    if (base.startsWith('_') || base.startsWith('.')) continue;
    if (rel.split('/').some((part) => part.startsWith('_') || part.startsWith('.'))) continue;

    const relNoExt = rel.replace(API_EXTENSIONS, '');
    const { segments, params } = parseSegments(relNoExt, site);
    const key = segments.map((s) => s.raw).join('/') || 'index';
    const route = routeForEndpoint(site.slug, segments);
    endpoints.push({
      key,
      relFile: rel,
      absFile: path.join(apiRoot, ...rel.split('/')),
      segments,
      params,
      isDynamic: params.length > 0,
      publicPath: `/api/${site.slug}${segments.map((s) => (s.type === 'param' ? `/:${s.name}` : `/${s.raw}`)).join('')}`,
      functionPath: `/api/${site.slug}/${ROUTER_SEGMENT}`,
      functionRelDir: routerRelDir(site.slug),
      routeSrc: route.src,
      routeDest: route.dest,
      maxDuration: maxDurationFor(site, key, segments),
    });
  }

  endpoints.sort((a, b) => {
    if (a.isDynamic !== b.isDynamic) return a.isDynamic ? 1 : -1;
    return a.key.localeCompare(b.key);
  });
  return endpoints;
}
