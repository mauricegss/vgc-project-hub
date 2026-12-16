/**
 * Codemods aplicados somente na cópia temporária do app (vendor/<slug>):
 *
 * 1. Prefixo de API no frontend: strings literais que começam com `/api/`
 *    passam a apontar para `/api/<slug>/`. Só substitui quando `/api/` é o
 *    início de um literal (logo após aspas ou crase), preservando URLs
 *    externas (`https://host/api/...`) e sendo idempotente.
 *
 * 2. Namespace de storage do navegador: chaves literais em
 *    localStorage/sessionStorage ganham o prefixo `<slug>:` para que apps no
 *    mesmo domínio nunca colidam entre si.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { escapeRegExp, listFilesRecursive, isTextFile, toPosix } from './fs.mjs';

const CODE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.html',
  '.htm',
  '.vue',
  '.svelte',
]);

/** Prefixa chamadas `fetch('/api/...')` / template literals `/api/...`. */
export function prefixApiPaths(text, slug) {
  const slugEsc = escapeRegExp(slug);
  const re = new RegExp(`(['"\`])\\/api\\/(?!${slugEsc}\\/)`, 'g');
  let count = 0;
  const out = text.replace(re, (_match, quote) => {
    count += 1;
    return `${quote}/api/${slug}/`;
  });
  return { text: out, count };
}

/** Prefixa chaves literais de localStorage/sessionStorage com `<slug>:`. */
export function namespaceStorageKeys(text, slug) {
  const keys = [];
  const prefix = `${slug}:`;
  let count = 0;

  const methodRe = /\b((?:window\.)?(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*)(['"])([^'"]+)\2/g;
  let out = text.replace(methodRe, (match, head, quote, key) => {
    if (key.startsWith(prefix)) return match;
    keys.push(key);
    count += 1;
    return `${head}${quote}${prefix}${key}${quote}`;
  });

  const bracketRe = /\b((?:window\.)?(?:localStorage|sessionStorage)\[)(['"])([^'"]+)\2(\])/g;
  out = out.replace(bracketRe, (match, head, quote, key, tail) => {
    if (key.startsWith(prefix)) return match;
    keys.push(key);
    count += 1;
    return `${head}${quote}${prefix}${key}${quote}${tail}`;
  });

  return { text: out, count, keys };
}

/**
 * Aplica os codemods no frontend do clone.
 * @returns {{ filesChanged: string[], apiReplacements: number, storageKeys: string[] }}
 */
export async function applyFrontendCodemods(siteDir, site, { log = () => {} } = {}) {
  const targets = new Set();
  for (const dir of site.frontendDirs ?? ['src']) {
    const abs = path.join(siteDir, dir);
    for (const rel of await listFilesRecursive(abs)) {
      const absFile = path.join(abs, rel);
      if (!CODE_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue;
      if (rel.endsWith('.d.ts')) continue;
      targets.add(absFile);
    }
  }
  const rootIndex = path.join(siteDir, 'index.html');
  try {
    await readFile(rootIndex, 'utf8');
    targets.add(rootIndex);
  } catch {
    // app sem index.html na raiz
  }

  const filesChanged = [];
  let apiReplacements = 0;
  const storageKeys = new Set();

  for (const file of [...targets].sort()) {
    const original = await readFile(file, 'utf8');
    const api = prefixApiPaths(original, site.slug);
    const storage = namespaceStorageKeys(api.text, site.slug);
    if (storage.text === original) continue;
    await writeFile(file, storage.text, 'utf8');
    filesChanged.push(toPosix(path.relative(siteDir, file)));
    apiReplacements += api.count;
    for (const key of storage.keys) storageKeys.add(key);
  }

  log(
    `[codemod] ${site.slug}: ${apiReplacements} chamada(s) /api/ prefixada(s), ` +
      `${storageKeys.size} chave(s) de storage isolada(s) em ${filesChanged.length} arquivo(s)`,
  );
  return {
    filesChanged,
    apiReplacements,
    storageKeys: [...storageKeys].sort(),
  };
}
