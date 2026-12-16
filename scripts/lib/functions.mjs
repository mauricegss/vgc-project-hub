/**
 * Empacotamento das funções serverless (Build Output API):
 * cada endpoint original vira um `.func` com o handler preservado e um
 * banner que aplica o isolamento de ambiente daquele app.
 */
import { createRequire } from 'node:module';
import { readFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build as esbuild } from 'esbuild';
import { discoverEndpoints } from './endpoints.mjs';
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
  const built = [];

  for (const endpoint of endpoints) {
    const funcDir = path.join(outputDir, ...endpoint.functionRelDir.split('/'));
    await ensureDir(funcDir);
    const outfile = path.join(funcDir, 'index.mjs');

    await esbuild({
      absWorkingDir: siteDir,
      entryPoints: [endpoint.absFile],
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

    const vcConfig = {
      runtime: site.node,
      handler: 'index.mjs',
      launcherType: 'Nodejs',
      shouldAddHelpers: true,
      maxDuration: endpoint.maxDuration,
    };
    await writeJson(path.join(funcDir, '.vc-config.json'), vcConfig);

    log(
      `[api] ${site.slug}: ${endpoint.key} -> ${endpoint.publicPath} ` +
        `(${endpoint.maxDuration}s${copied.size > 0 ? `, externos: ${[...copied].length}` : ''})`,
    );
    built.push({ ...endpoint, siteSlug: site.slug, funcDirRel: endpoint.functionRelDir });
  }

  return built;
}
