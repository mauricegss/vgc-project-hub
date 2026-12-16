/**
 * Empacotamento das funções serverless (Build Output API):
 * todos os endpoints de um app viram uma única função roteadora `.func`
 * (limite Hobby de 12 funções por deployment), com os handlers preservados e
 * um banner que aplica o isolamento de ambiente daquele app.
 */
import { createRequire } from 'node:module';
import { readFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build as esbuild } from 'esbuild';
import { discoverEndpoints, ROUTER_QUERY_PARAM, routeTokenForEndpointKey } from './endpoints.mjs';
import { computeSiteEnv, buildEnvBanner } from './env.mjs';
import { ensureDir, pathExists, readJson, writeJson, escapeRegExp } from './fs.mjs';

async function resolvePackageDir(pkg, siteDir) {
  const direct = path.join(siteDir, 'node_modules', ...pkg.split('/'));
  if (await pathExists(path.join(direct, 'package.json'))) return direct;
  const require = createRequire(path.join(siteDir, 'package.json'));
  try {
    return path.dirname(require.resolve(`${pkg}/package.json`));
  } catch (error) {
    throw new Error(`[functions] dependência externa "${pkg}" não encontrada em ${siteDir}: ${error.message}`);
  }
}

/** Copia um pacote externo e suas dependências de runtime para a função. */
async function copyExternalPackage(pkg, siteDir, funcDir, copied, required) {
  const srcDir = await resolvePackageDir(pkg, siteDir);
  const real = path.resolve(srcDir);
  if (copied.has(real)) return;
  copied.add(real);

  const destDir = path.join(funcDir, 'node_modules', ...pkg.split('/'));
  await mkdir(path.dirname(destDir), { recursive: true });
  await cp(srcDir, destDir, { recursive: true, force: true, dereference: true });

  let pkgJson;
  try {
    pkgJson = await readJson(path.join(srcDir, 'package.json'));
  } catch {
    return;
  }
  const deps = {
    ...(pkgJson.dependencies ?? {}),
  };
  for (const dep of Object.keys(deps)) {
    try {
      await copyExternalPackage(dep, siteDir, funcDir, copied, false);
    } catch (error) {
      if (required) throw error;
    }
  }
}

function importsPackage(bundleText, pkg) {
  const re = new RegExp(
    `(?:from\\s*|require\\(\\s*|import\\(\\s*)(['"])${escapeRegExp(pkg)}\\1`,
  );
  return re.test(bundleText);
}

/** Monta o entrypoint sintético do roteador de APIs de um app. */
function buildRouterSource(endpoints, siteDir) {
  const imports = [];
  const routes = [];
  endpoints.forEach((endpoint, index) => {
    const rel = path.relative(siteDir, endpoint.absFile).split(path.sep).join('/');
    const specifier = rel.startsWith('.') ? rel : `./${rel}`;
    imports.push(`import h${index} from ${JSON.stringify(specifier)};`);
    routes.push(`  ${JSON.stringify(routeTokenForEndpointKey(endpoint.key))}: h${index},`);
  });
  return `${imports.join('\n')}
// Roteador gerado pelo Hub: dispatch interno por endpoint original do app.
const ROUTES = {
${routes.join('\n')}
};
const ROUTER_KEY = ${JSON.stringify(ROUTER_QUERY_PARAM)};
export default async function handler(req, res) {
  const raw = req?.query?.[ROUTER_KEY];
  const token = Array.isArray(raw) ? raw[0] : raw;
  const target =
    typeof token === 'string' && Object.prototype.hasOwnProperty.call(ROUTES, token)
      ? ROUTES[token]
      : null;
  if (typeof target !== 'function') {
    return res.status(404).json({ error: 'Rota não encontrada.' });
  }
  if (req?.query && Object.prototype.hasOwnProperty.call(req.query, ROUTER_KEY)) {
    const query = { ...req.query };
    delete query[ROUTER_KEY];
    try {
      Object.defineProperty(req, 'query', {
        value: query,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } catch {
      // Request não extensível: o handler original ignora a query interna.
    }
  }
  return target(req, res);
}
`;
}

export async function buildEndpointFunctions({
  site,
  siteDir,
  outputDir,
  registry,
  log = () => {},
}) {
  const endpoints = await discoverEndpoints(siteDir, site, { log });
  if (endpoints.length === 0) return [];

  const siteEnv = computeSiteEnv(site, registry);
  const banner = buildEnvBanner(siteEnv);
  const routerRel = endpoints[0].functionRelDir;
  const funcDir = path.join(outputDir, ...routerRel.split('/'));
  await ensureDir(funcDir);
  const outfile = path.join(funcDir, 'index.mjs');

  await esbuild({
    absWorkingDir: siteDir,
    stdin: {
      contents: buildRouterSource(endpoints, siteDir),
      resolveDir: siteDir,
      sourcefile: 'vgc-api-router.ts',
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'bundle',
    external: site.external ?? [],
    banner: { js: banner },
    logLevel: 'silent',
    sourcemap: false,
    legalComments: 'none',
  });

  const bundleText = await readFile(outfile, 'utf8');
  const copied = new Set();
  for (const pkg of site.external ?? []) {
    if (importsPackage(bundleText, pkg)) {
      await copyExternalPackage(pkg, siteDir, funcDir, copied, true);
    }
  }

  // A função roteadora atende todos os endpoints do app: usa o maior prazo.
  const maxDuration = Math.max(...endpoints.map((endpoint) => endpoint.maxDuration));
  const vcConfig = {
    runtime: site.node,
    handler: 'index.mjs',
    launcherType: 'Nodejs',
    shouldAddHelpers: true,
    maxDuration,
  };
  await writeJson(path.join(funcDir, '.vc-config.json'), vcConfig);

  log(
    `[api] ${site.slug}: ${endpoints.length} endpoint(s) em ${routerRel} ` +
      `(${maxDuration}s${copied.size > 0 ? `, externos: ${[...copied].length}` : ''})`,
  );
  return endpoints.map((endpoint) => ({
    ...endpoint,
    siteSlug: site.slug,
    funcDirRel: routerRel,
  }));
}
