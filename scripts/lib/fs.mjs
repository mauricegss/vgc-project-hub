/** Utilidades de filesystem/paths compartilhadas pelo build. */
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const toPosix = (value) => String(value).split(path.sep).join('/');

/** Resolve um caminho relativo em formato POSIX dentro de uma raiz. */
export const fromPosix = (root, rel) => path.join(root, ...String(rel).split('/'));

export async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
}

export async function emptyDir(dir) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

export async function removePath(target) {
  await rm(target, { recursive: true, force: true });
}

export async function copyDir(src, dest, options = {}) {
  await cp(src, dest, {
    recursive: true,
    force: true,
    ...options,
  });
}

/** Lista arquivos recursivamente (caminhos POSIX relativos à raiz), ordenados. */
export async function listFilesRecursive(root) {
  const out = [];
  async function walk(dir, rel) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs, nextRel);
      else if (entry.isFile()) out.push(nextRel);
      else if (entry.isSymbolicLink()) {
        try {
          const info = await stat(abs);
          if (info.isDirectory()) await walk(abs, nextRel);
          else out.push(nextRel);
        } catch {
          // link quebrado: ignora
        }
      }
    }
  }
  await walk(root, '');
  return out;
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function writeJson(file, value, { pretty = true } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, pretty ? 2 : 0)}\n`, 'utf8');
}

export async function writeText(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const TEXT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.json',
  '.txt',
  '.svg',
  '.webmanifest',
  '.xml',
]);

export function isTextFile(file) {
  return TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

/** Tamanho total (bytes) de uma árvore de diretórios, sem seguir symlinks. */
export async function dirSize(root) {
  let total = 0;
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) {
        try {
          total += (await stat(abs)).size;
        } catch {
          // ignora
        }
      }
    }
  }
  await walk(root);
  return total;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}
