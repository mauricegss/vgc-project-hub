#!/usr/bin/env node
/**
 * Executa `node --test` de forma portátil entre Node 22+ e Windows/Linux.
 *
 * O runner do Node 22 não aceita diretórios como argumento posicional e o
 * `cmd.exe` do Windows não expande globs. Este wrapper lista recursivamente os
 * arquivos `*.test.mjs` dos diretórios informados e passa caminhos explícitos.
 *
 * Uso: node scripts/run-tests.mjs tests/unit tests/workflows
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listTests(entry) {
  const abs = path.resolve(ROOT, entry);
  let stat;
  try {
    stat = statSync(abs);
  } catch {
    throw new Error(`Caminho de teste não encontrado: ${entry}`);
  }
  if (stat.isFile()) return /\.test\.mjs$/.test(abs) ? [path.relative(ROOT, abs)] : [];
  const files = [];
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && /\.test\.mjs$/.test(item.name)) {
        files.push(path.relative(ROOT, full));
      }
    }
  };
  walk(abs);
  return files;
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('Uso: node scripts/run-tests.mjs <diretório|arquivo> [...]');
  process.exit(2);
}

const files = [...new Set(targets.flatMap(listTests))].sort();
if (files.length === 0) {
  console.error(`Nenhum arquivo *.test.mjs encontrado em: ${targets.join(', ')}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: ROOT,
  stdio: 'inherit',
});
if (result.error) {
  console.error(`[run-tests] falha ao executar node --test: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
