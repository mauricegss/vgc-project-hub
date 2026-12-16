#!/usr/bin/env node
/**
 * Verifica o output já gerado em `.vercel/output` (sem rebuild).
 * Uso: node scripts/verify-output.mjs [diretório-output]
 */
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadRegistry } from './lib/registry.mjs';
import { verifyOutput } from './lib/verify.mjs';

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function run(argv = process.argv.slice(2)) {
  const outputDir = path.resolve(argv[0] ?? path.join(HUB_ROOT, '.vercel/output'));
  const configArg = argv.indexOf('--config');
  const configPath = configArg !== -1 ? argv[configArg + 1] : process.env.HUB_CONFIG ?? path.join(HUB_ROOT, 'hub.config.mjs');
  const registry = await loadRegistry(configPath);
  await verifyOutput({ outputDir, registry, log: (message) => console.log(message) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
