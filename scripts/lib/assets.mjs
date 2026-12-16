/**
 * Ajuste pós-build de URLs de arquivos públicos (`public/`).
 *
 * O Vite aplica `--base` nos assets do bundle, mas URLs absolutas escritas à
 * mão em HTML (ex.: `<meta property="og:image" content="/og-image.png">`) ou
 * em strings JS/CSS não são reescritas pelo Vite. Aqui cada referência a um
 * arquivo de `public/` ganha o prefixo `/<slug>/` uma única vez.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { escapeRegExp, listFilesRecursive, toPosix } from './fs.mjs';

const REWRITE_EXTENSIONS = new Set(['.html', '.htm', '.css', '.js', '.mjs']);

function publicFilePattern(rel) {
  const escaped = escapeRegExp(`/${rel}`);
  return new RegExp(`(?<![\\w./-])${escaped}(?![\\w.-])`, 'g');
}

export function rewritePublicAssetUrlsInText(text, slug, publicFiles) {
  let out = text;
  let replacements = 0;
  const files = [];
  for (const rawRel of publicFiles) {
    const rel = toPosix(rawRel).replace(/^\/+/, '');
    if (!rel) continue;
    const re = publicFilePattern(rel);
    let hit = false;
    out = out.replace(re, () => {
      hit = true;
      replacements += 1;
      return `/${slug}/${rel}`;
    });
    if (hit) files.push(rel);
  }
  return { text: out, replacements, files };
}

export function findUnprefixedPublicRefs(text, publicFiles) {
  const found = [];
  for (const rawRel of publicFiles) {
    const rel = toPosix(rawRel).replace(/^\/+/, '');
    if (!rel) continue;
    if (publicFilePattern(rel).test(text)) found.push(rel);
  }
  return found;
}

export async function rewritePublicAssetUrls({ dir, slug, publicFiles, log = () => {} }) {
  if (!publicFiles || publicFiles.length === 0) return { filesChanged: [], replacements: 0 };
  const targets = (await listFilesRecursive(dir)).filter((rel) =>
    REWRITE_EXTENSIONS.has(path.extname(rel).toLowerCase()),
  );
  const filesChanged = [];
  let replacements = 0;
  for (const rel of targets) {
    const abs = path.join(dir, ...rel.split('/'));
    const original = await readFile(abs, 'utf8');
    const result = rewritePublicAssetUrlsInText(original, slug, publicFiles);
    if (result.replacements === 0) continue;
    await writeFile(abs, result.text, 'utf8');
    filesChanged.push(rel);
    replacements += result.replacements;
  }
  if (replacements > 0) {
    log(`[assets] ${slug}: ${replacements} URL(s) de public/ prefixada(s) com /${slug}/`);
  }
  return { filesChanged, replacements };
}
