import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadRegistry } from '../../scripts/lib/registry.mjs';
import { remoteHead, diffSites, fetchManifest, pollOnce } from '../../scripts/lib/poll.mjs';
import { ROOT } from '../helpers/fixtures.mjs';

const fakeResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

async function realRegistry() {
  return loadRegistry(path.join(ROOT, 'hub.config.mjs'));
}

test('diffSites compara HEAD remoto com o commit publicado por site', async () => {
  const registry = await realRegistry();
  const manifest = {
    sites: [
      { slug: 'my-teams', commit: 'aaa' },
      { slug: 'channel-teams', commit: 'bbb' },
      { slug: 'top-teams', commit: 'ccc' },
    ],
  };
  const remote = {
    'https://github.com/mauricegss/vgc-my-teams': 'aaa',
    'https://github.com/mauricegss/vgc-channel-teams': 'bbb-new',
    'https://github.com/mauricegss/vgc-top-teams': 'ccc',
  };
  const result = diffSites(registry, manifest, (repo, branch) => {
    assert.equal(branch, 'main');
    return remote[repo];
  });
  assert.deepEqual(
    result.map((site) => [site.slug, site.changed, site.remoteCommit, site.deployedCommit]),
    [
      ['my-teams', false, 'aaa', 'aaa'],
      ['channel-teams', true, 'bbb-new', 'bbb'],
      ['top-teams', false, 'ccc', 'ccc'],
    ],
  );
});

test('diffSites considera mudança quando não há manifesto publicado', async () => {
  const registry = await realRegistry();
  const result = diffSites(registry, null, () => 'abc');
  assert.ok(result.every((site) => site.changed === true));
  assert.ok(result.every((site) => site.deployedCommit === null));
});

test('pollOnce (nada mudou) não aciona deploy hook', async () => {
  const registry = await realRegistry();
  const manifest = {
    sites: registry.sites.map((site) => ({ slug: site.slug, commit: `sha-${site.slug}` })),
  };
  const remoteByRepo = Object.fromEntries(
    registry.sites.map((site) => [site.repo, `sha-${site.slug}`]),
  );
  const result = await pollOnce({
    registry,
    manifest,
    deployHookUrl: 'https://hooks.example/deploy',
    resolveHead: (repo) => remoteByRepo[repo],
    fetchImpl: async () => {
      throw new Error('não deveria chamar fetch');
    },
  });
  assert.equal(result.changed, false);
  assert.equal(result.deployed, false);
  assert.ok(result.sites.every((site) => site.changed === false));
});

test('pollOnce alterado em dry-run indica mudança sem chamar o hook', async () => {
  const registry = await realRegistry();
  const manifest = {
    sites: registry.sites.map((site) => ({ slug: site.slug, commit: 'old' })),
  };
  let fetchCalls = 0;
  const result = await pollOnce({
    registry,
    manifest,
    deployHookUrl: 'https://hooks.example/deploy',
    dryRun: true,
    resolveHead: () => 'new',
    fetchImpl: async () => {
      fetchCalls += 1;
      return fakeResponse(200, {});
    },
  });
  assert.equal(result.changed, true);
  assert.equal(result.deployed, false);
  assert.equal(result.dryRun, true);
  assert.equal(fetchCalls, 0);
});

test('pollOnce aciona POST no deploy hook somente quando muda', async () => {
  const registry = await realRegistry();
  const manifest = {
    sites: [
      { slug: 'my-teams', commit: 'same' },
      { slug: 'channel-teams', commit: 'old' },
      { slug: 'top-teams', commit: 'same2' },
    ],
  };
  const remote = {
    'https://github.com/mauricegss/vgc-my-teams': 'same',
    'https://github.com/mauricegss/vgc-channel-teams': 'new',
    'https://github.com/mauricegss/vgc-top-teams': 'same2',
  };
  const requests = [];
  const result = await pollOnce({
    registry,
    manifest,
    deployHookUrl: 'https://hooks.example/deploy',
    manifestUrl: 'https://hub.example/hub-manifest.json',
    resolveHead: (repo) => remote[repo],
    fetchImpl: async (url, options) => {
      requests.push({ url, method: options?.method });
      return fakeResponse(200, { job: { id: 'job_1' } });
    },
  });
  assert.equal(result.changed, true);
  assert.equal(result.deployed, true);
  assert.deepEqual(requests, [{ url: 'https://hooks.example/deploy', method: 'POST' }]);
});

test('pollOnce acusa mudanças sem deploy hook e erro HTTP do hook', async () => {
  const registry = await realRegistry();
  const manifest = { sites: [] };
  await assert.rejects(
    () =>
      pollOnce({
        registry,
        manifest,
        deployHookUrl: null,
        resolveHead: () => 'new',
        fetchImpl: async () => fakeResponse(200, {}),
      }),
    /DEPLOY_HOOK_URL|deploy hook/i,
  );
  await assert.rejects(
    () =>
      pollOnce({
        registry,
        manifest,
        deployHookUrl: 'https://hooks.example/deploy',
        resolveHead: () => 'new',
        fetchImpl: async () => fakeResponse(500, 'falhou'),
      }),
    /HTTP 500/,
  );
});

test('fetchManifest trata 404, erro HTTP, erro de rede e JSON inválido', async () => {
  assert.equal(
    await fetchManifest('https://hub.example/hub-manifest.json', {
      fetchImpl: async () => fakeResponse(404, ''),
    }),
    null,
  );

  await assert.rejects(
    () =>
      fetchManifest('https://hub.example/hub-manifest.json', {
        fetchImpl: async () => fakeResponse(503, ''),
      }),
    /HTTP 503/,
  );

  await assert.rejects(
    () =>
      fetchManifest('https://hub.example/hub-manifest.json', {
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
      }),
    /não foi possível ler/i,
  );

  await assert.rejects(
    () =>
      fetchManifest('https://hub.example/hub-manifest.json', {
        fetchImpl: async () => ({
          status: 200,
          ok: true,
          json: async () => {
            throw new SyntaxError('bad json');
          },
          text: async () => 'bad json',
        }),
      }),
    /manifesto inválido/i,
  );

  const manifest = { manifestVersion: 1, sites: [] };
  assert.deepEqual(
    await fetchManifest('https://hub.example/hub-manifest.json', {
      fetchImpl: async () => fakeResponse(200, manifest),
    }),
    manifest,
  );
});

test('remoteHead usa git ls-remote e falha claramente', () => {
  // porta local fechada: erro rápido, sem depender de rede externa
  assert.throws(
    () => remoteHead('https://127.0.0.1:9/nao-existe.git', 'main', { timeoutMs: 5000 }),
    /git ls-remote falhou/,
  );
});
