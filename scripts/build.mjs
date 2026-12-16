#!/usr/bin/env node
/**
 * Build do VGC Project Hub.
 *
 * Para cada site "live" do registro:
 *   1. clona o repositório original para vendor/<slug>/ (cópia temporária);
 *   2. adapta a cópia: prefixo /api/<slug>/ no frontend e namespace de storage;
 *   3. instala dependências e roda o build original com `--base=/<slug>/`;
 *   4. publica o dist em static/<slug>/ e ajusta URLs de public/;
 *   5. empacota cada handler de api/ como função Vercel com isolamento de env.
 * Depois gera a landing, o 404, o hub-manifest.json, o config.json (rotas e
 * crons Hobby) e verifica todo o output.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  copyDir,
  emptyDir,
  ensureDir,
  pathExists,
  listFilesRecursive,
  writeJson,
} from './lib/fs.mjs';
import { loadRegistry } from './lib/registry.mjs';
import { prepareSource } from './lib/source.mjs';
import { applyFrontendCodemods } from './lib/codemod.mjs';
import { computeSiteEnv } from './lib/env.mjs';
import { buildEndpointFunctions } from './lib/functions.mjs';
import { buildOutputConfig } from './lib/routes.mjs';
import { generateHubStatic } from './lib/landing.mjs';
import { rewritePublicAssetUrls } from './lib/assets.mjs';
import { verifyOutput } from './lib/verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HUB_ROOT = path.resolve(HERE, '..');

const isWindows = process.platform === 'win32';
const npmCommand = isWindows ? 'npm.cmd' : 'npm';

function runNpm(args, { cwd, env, label, timeoutMs = 10 * 60 * 1000 }) {
  const result = spawnSync(npmCommand, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    shell: isWindows,
  });
  if (result.error) {
    throw new Error(`[build] ${label}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`[build] ${label} falhou (código ${result.status}):\n${output}`);
  }
  return result;
}

function expandBuildArgs(site, args) {
  const base = `/${site.slug}/`;
  return (args ?? []).map((arg) =>
    String(arg)
      .replaceAll('{base}', base)
      .replaceAll('{slug}', site.slug),
  );
}

async function buildSiteApp(site, { sourceDir, env, log }) {
  const hasLock = await pathExists(path.join(sourceDir, 'package-lock.json'));
  const useCi = site.install === 'ci' || (site.install === 'auto' && hasLock);
  const installArgs = useCi
    ? ['ci', '--no-audit', '--no-fund']
    : ['install', '--no-audit', '--no-fund'];
  log(`[build] ${site.slug}: ${useCi ? 'npm ci' : 'npm install'}`);
  runNpm(installArgs, { cwd: sourceDir, env, label: `${site.slug} install` });

  const buildArgs = expandBuildArgs(site, site.buildArgs);
  log(`[build] ${site.slug}: build original${buildArgs.length ? ` (${buildArgs.join(' ')})` : ''}`);
  if (site.buildCommand) {
    const extra = buildArgs.map((arg) => `"${arg.replaceAll('"', '\\"')}"`).join(' ');
    const command = `${site.buildCommand}${extra ? ` ${extra}` : ''}`;
    const result = spawnSync(command, {
      cwd: sourceDir,
      env,
      encoding: 'utf8',
      timeout: 10 * 60 * 1000,
      maxBuffer: 64 * 1024 * 1024,
      shell: true,
    });
    if (result.error) throw new Error(`[build] ${site.slug}: ${result.error.message}`);
    if (result.status !== 0) {
      const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      throw new Error(`[build] ${site.slug}: build falhou (código ${result.status}):\n${output}`);
    }
  } else {
    const args = ['run', 'build'];
    if (buildArgs.length > 0) args.push('--', ...buildArgs);
    runNpm(args, { cwd: sourceDir, env, label: `${site.slug} build` });
  }

  const distDir = path.join(sourceDir, site.distDir ?? 'dist');
  if (!(await pathExists(distDir))) {
    throw new Error(`[build] ${site.slug}: diretório de saída "${site.distDir ?? 'dist'}" não encontrado após o build.`);
  }
  if (!(await pathExists(path.join(distDir, 'index.html')))) {
    throw new Error(`[build] ${site.slug}: "${site.distDir ?? 'dist'}/index.html" não encontrado após o build.`);
  }
  return distDir;
}

export async function buildHub(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? HUB_ROOT);
  const configPath = path.resolve(options.configPath ?? path.join(rootDir, 'hub.config.mjs'));
  const outputDir = path.resolve(options.outputDir ?? path.join(rootDir, '.vercel/output'));
  const vendorDir = path.resolve(options.vendorDir ?? path.join(rootDir, 'vendor'));
  const env = options.env ?? process.env;
  const log = options.quiet ? () => {} : options.log ?? ((message) => console.log(message));
  const hubDir = options.hubDir ?? path.join(HUB_ROOT, 'hub');
  const envBuildTime = typeof env.HUB_BUILD_TIME === 'string' ? env.HUB_BUILD_TIME.trim() : '';
  const generatedAt =
    options.generatedAt ??
    (envBuildTime && Number.isFinite(Date.parse(envBuildTime)) ? envBuildTime : new Date().toISOString());

  log(`[hub] build iniciado (${generatedAt})`);
  const registry = await loadRegistry(configPath);
  const liveSites = registry.sites.filter((site) => site.status === 'live');

  await emptyDir(outputDir);
  const staticDir = path.join(outputDir, 'static');
  const functionsDir = path.join(outputDir, 'functions');
  await ensureDir(staticDir);
  await ensureDir(functionsDir);
  await ensureDir(vendorDir);

  const builtSites = [];
  const endpointsBySlug = {};

  for (const site of liveSites) {
    log(`[site] ${site.slug}: ${site.repo} (${site.branch})`);
    const source = await prepareSource(site, { vendorDir, rootDir, env, log });
    const codemod = await applyFrontendCodemods(source.dir, site, { log });

    const distDir = await buildSiteApp(site, { sourceDir: source.dir, env, log });
    const siteStatic = path.join(staticDir, site.slug);
    await emptyDir(siteStatic);
    await copyDir(distDir, siteStatic);

    const publicDir = path.join(source.dir, 'public');
    const publicFiles = (await pathExists(publicDir)) ? await listFilesRecursive(publicDir) : [];
    await rewritePublicAssetUrls({ dir: siteStatic, slug: site.slug, publicFiles, log });

    const endpoints = await buildEndpointFunctions({
      site,
      siteDir: source.dir,
      outputDir,
      registry,
      log,
    });
    endpointsBySlug[site.slug] = endpoints;

    builtSites.push({
      slug: site.slug,
      commit: source.commit,
      builtAt: generatedAt,
      source: source.source,
      env: computeSiteEnv(site, registry),
      endpoints,
      codemod,
      publicFiles,
    });
    log(`[site] ${site.slug}: pronto (${endpoints.length} endpoint(s), commit ${source.commit.slice(0, 12)})`);
  }

  const manifest = await generateHubStatic({
    hubDir,
    outputDir,
    registry,
    builtSites,
    generatedAt,
    log,
  });

  const config = buildOutputConfig(registry, endpointsBySlug);
  await writeJson(path.join(outputDir, 'config.json'), config);

  const report = { builtSites, endpointsBySlug, sourceDir: rootDir };
  if (options.verify !== false) {
    await verifyOutput({ outputDir, registry, report, log });
  }

  const functionCount = new Set(
    Object.values(endpointsBySlug)
      .flat()
      .map((endpoint) => endpoint.funcDirRel ?? endpoint.functionRelDir)
      .filter(Boolean),
  ).size;
  log(`[hub] build concluído: ${liveSites.length} site(s), ${functionCount} função(ões), saída em ${outputDir}`);
  return { outputDir, registry, builtSites, endpointsBySlug, manifest, config, report };
}

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') out.configPath = argv[++i];
    else if (arg === '--output') out.outputDir = argv[++i];
    else if (arg === '--vendor') out.vendorDir = argv[++i];
    else if (arg === '--no-verify') out.verify = false;
    else if (arg === '--quiet') out.quiet = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log('Uso: node scripts/build.mjs [--config hub.config.mjs] [--output .vercel/output] [--vendor vendor] [--no-verify]');
    process.exit(0);
  }
  buildHub(cli).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
