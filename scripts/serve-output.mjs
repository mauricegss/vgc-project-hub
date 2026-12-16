#!/usr/bin/env node
/**
 * Preview local do output da Vercel (emulador das rotas + funções).
 * Uso: node scripts/serve-output.mjs [diretório-output]
 *      PORT=3000 HUB_FUNCTION_ENV_FILE=.env node scripts/serve-output.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startEmulator } from './lib/emulator.mjs';

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function runCli(argv = process.argv.slice(2)) {
  const outputDir = path.resolve(argv[0] ?? path.join(HUB_ROOT, '.vercel/output'));
  const port = Number(process.env.PORT || 3000);
  const emulator = await startEmulator({
    outputDir,
    port,
    log: (message) => console.log(message),
  });
  console.log(`VGC Project Hub (preview local): ${emulator.url}`);
  console.log('Pressione Ctrl+C para encerrar.');
  const shutdown = async () => {
    await emulator.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return emulator;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
