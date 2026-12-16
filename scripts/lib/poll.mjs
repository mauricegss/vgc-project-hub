/**
 * Lógica de auto-deploy: compara o HEAD remoto de cada repositório original
 * com o commit publicado no último deploy (lido de /hub-manifest.json).
 * Só aciona o Vercel Deploy Hook se algum site mudou.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadRegistry, liveSites } from './registry.mjs';

export function remoteHead(repo, branch, { cwd = process.cwd(), timeoutMs = 60_000 } = {}) {
  const result = spawnSync('git', ['ls-remote', repo, `refs/heads/${branch}`], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (result.error) throw new Error(`git ls-remote falhou para ${repo}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`git ls-remote falhou para ${repo}: ${(result.stderr || result.stdout || '').trim()}`);
  }
  const line = result.stdout.split(/\r?\n/).find((item) => item.trim().length > 0);
  if (!line) throw new Error(`branch "${branch}" não encontrada em ${repo}`);
  return line.split(/\s+/)[0];
}

export async function fetchManifest(manifestUrl, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(manifestUrl, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`não foi possível ler ${manifestUrl}: ${error.message}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`manifesto respondeu HTTP ${response.status} em ${manifestUrl}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`manifesto inválido em ${manifestUrl}: ${error.message}`);
  }
}

export function diffSites(registry, manifest, resolveHead = remoteHead) {
  const results = [];
  for (const site of liveSites(registry)) {
    const remoteCommit = resolveHead(site.repo, site.branch);
    const deployed = manifest?.sites?.find((entry) => entry.slug === site.slug)?.commit ?? null;
    results.push({
      slug: site.slug,
      repo: site.repo,
      branch: site.branch,
      remoteCommit,
      deployedCommit: deployed,
      changed: deployed !== remoteCommit,
    });
  }
  return results;
}

export async function pollOnce({
  registry,
  manifest,
  manifestUrl,
  deployHookUrl,
  dryRun = false,
  fetchImpl = fetch,
  resolveHead = remoteHead,
  log = () => {},
}) {
  const sites = diffSites(registry, manifest, resolveHead);
  const changedSites = sites.filter((site) => site.changed);
  for (const site of sites) {
    log(
      `[poll] ${site.slug}: remoto ${site.remoteCommit.slice(0, 12)} | publicado ${
        site.deployedCommit ? site.deployedCommit.slice(0, 12) : '(nenhum)'
      } => ${site.changed ? 'MUDOU' : 'sem mudanças'}`,
    );
  }
  if (changedSites.length === 0) {
    log('[poll] nada mudou; deploy hook não acionado.');
    return { changed: false, deployed: false, dryRun, sites };
  }
  if (dryRun) {
    log('[poll] dry-run: deploy hook NÃO acionado.');
    return { changed: true, deployed: false, dryRun: true, sites };
  }
  if (!deployHookUrl) {
    throw new Error('há mudanças, mas DEPLOY_HOOK_URL (--deploy-hook) não foi configurado.');
  }
  let response;
  try {
    response = await fetchImpl(deployHookUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`falha ao acionar o deploy hook: ${error.message}`);
  }
  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 500);
    } catch {
      // ignora corpo inválido
    }
    throw new Error(`deploy hook respondeu HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  log(`[poll] mudanças em ${changedSites.map((site) => site.slug).join(', ')}; deploy hook acionado.`);
  if (manifestUrl) log(`[poll] manifesto conferido em ${manifestUrl}`);
  return { changed: true, deployed: true, dryRun: false, sites };
}
