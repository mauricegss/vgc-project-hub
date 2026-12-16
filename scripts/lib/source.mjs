/**
 * Obtenção do código-fonte de cada app.
 *
 * - Produção/Vercel: `git clone --depth 1 --branch <branch>` do repositório
 *   original para `vendor/<slug>/` (ignorado pelo git). O original nunca é
 *   alterado; todas as adaptações acontecem nessa cópia temporária.
 * - Desenvolvimento local: env `HUB_SOURCE_<SLUG>` pode apontar para um
 *   checkout local; o Hub copia (sem `.git`, `node_modules`, `dist`, etc.)
 *   para `vendor/<slug>/` antes de adaptar. O original continua intocado.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { ensureDir, emptyDir, copyDir, pathExists, removePath } from './fs.mjs';

const OVERRIDE_EXCLUDES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.vercel',
  '.frames',
  '.local-store.json',
  'vendor',
]);

export function sourceOverrideEnvName(slug) {
  return `HUB_SOURCE_${slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

function git(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (result.error) throw new Error(`git ${args[0]} falhou: ${result.error.message}`);
  return result;
}

async function localCommit(dir) {
  if (!(await pathExists(path.join(dir, '.git')))) return 'local';
  const result = git(['rev-parse', 'HEAD'], dir);
  return result.status === 0 ? result.stdout.trim() : 'local';
}

/**
 * @returns {Promise<{ dir: string, commit: string, source: 'git' | 'local' }>}
 */
export async function prepareSource(site, { vendorDir, rootDir, env = process.env, log = () => {} }) {
  const dest = path.join(vendorDir, site.slug);
  await emptyDir(dest);

  const overrideKey = sourceOverrideEnvName(site.slug);
  const override = env[overrideKey];
  if (override && String(override).trim()) {
    const src = path.resolve(rootDir, String(override).trim());
    if (!(await pathExists(src))) {
      throw new Error(`[source] ${overrideKey} aponta para um diretório inexistente: ${src}`);
    }
    log(`[fonte] ${site.slug}: cópia local de ${src}`);
    await copyDir(src, dest, {
      filter: (item) => {
        const rel = path.relative(src, item);
        if (!rel) return true;
        return !OVERRIDE_EXCLUDES.has(rel.split(path.sep)[0]);
      },
    });
    const commit = await localCommit(src);
    return { dir: dest, commit, source: 'local' };
  }

  log(`[fonte] ${site.slug}: clonando ${site.repo} (${site.branch})`);
  await ensureDir(vendorDir);
  const clone = git(
    ['clone', '--quiet', '--depth', '1', '--branch', site.branch, '--single-branch', site.repo, dest],
    rootDir,
  );
  if (clone.status !== 0) {
    await removePath(dest);
    throw new Error(
      `[source] falha ao clonar ${site.repo} (${site.branch}):\n${(clone.stderr || clone.stdout || '').trim()}`,
    );
  }
  const head = git(['rev-parse', 'HEAD'], dest);
  if (head.status !== 0) {
    throw new Error(`[source] não foi possível ler o commit de ${site.slug}: ${(head.stderr || '').trim()}`);
  }
  return { dir: dest, commit: head.stdout.trim(), source: 'git' };
}
