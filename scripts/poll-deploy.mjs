#!/usr/bin/env node
/**
 * Auto-deploy do Hub (usado pelo GitHub Actions agendado):
 *   - lê o /hub-manifest.json publicado;
 *   - compara o commit de cada site com o HEAD remoto do respectivo repo;
 *   - aciona o Vercel Deploy Hook somente quando algo mudou.
 *
 * Variáveis/argumentos:
 *   HUB_URL ou HUB_MANIFEST_URL / --manifest-url
 *   DEPLOY_HOOK_URL / --deploy-hook
 *   HUB_CONFIG / --config (padrão: hub.config.mjs)
 *   --dry-run
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRegistry } from './lib/registry.mjs';
import { fetchManifest, pollOnce } from './lib/poll.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--manifest-url') out.manifestUrl = argv[++i];
    else if (arg === '--deploy-hook') out.deployHookUrl = argv[++i];
    else if (arg === '--config') out.configPath = argv[++i];
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

export async function run(argv = process.argv.slice(2), env = process.env) {
  const cli = parseArgs(argv);
  if (cli.help) {
    console.log(
      'Uso: node scripts/poll-deploy.mjs [--manifest-url URL] [--deploy-hook URL] [--config hub.config.mjs] [--dry-run]',
    );
    return { help: true };
  }
  const configPath = path.resolve(cli.configPath ?? env.HUB_CONFIG ?? path.join(process.cwd(), 'hub.config.mjs'));
  const registry = await loadRegistry(configPath);

  let manifestUrl = cli.manifestUrl ?? env.HUB_MANIFEST_URL ?? null;
  if (!manifestUrl && env.HUB_URL) {
    manifestUrl = `${String(env.HUB_URL).replace(/\/+$/, '')}/hub-manifest.json`;
  }
  if (!manifestUrl) {
    throw new Error('defina HUB_URL (ex.: https://seu-hub.vercel.app) ou --manifest-url/HUB_MANIFEST_URL.');
  }
  const deployHookUrl = cli.deployHookUrl ?? env.DEPLOY_HOOK_URL ?? null;
  const log = (message) => console.log(message);
  log(`[poll] verificando ${registry.sites.filter((site) => site.status === 'live').length} site(s) em ${manifestUrl}`);
  const manifest = await fetchManifest(manifestUrl);
  return pollOnce({
    registry,
    manifest,
    manifestUrl,
    deployHookUrl,
    dryRun: Boolean(cli.dryRun),
    log,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
