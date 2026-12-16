import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  prefixApiPaths,
  namespaceStorageKeys,
  applyFrontendCodemods,
} from '../../scripts/lib/codemod.mjs';
import { createFixtureApp, makeTempDir, cleanupTempDir } from '../helpers/fixtures.mjs';

test('prefixApiPaths prefixa strings e template literals, uma única vez', () => {
  const source = [
    "fetch('/api/teams')",
    'fetch("/api/copies")',
    'fetch(`/api/channels?id=${id}`)',
    "fetch('/api/my-teams/teams')",
    "fetch('/api/other/route')",
    "fetch('https://example.com/api/teams')",
    "const doc = 'veja /api/teams na docs'",
  ].join('\n');

  const result = prefixApiPaths(source, 'my-teams');
  assert.equal(result.count, 4);
  assert.ok(result.text.includes("fetch('/api/my-teams/teams')"));
  assert.ok(result.text.includes('fetch("/api/my-teams/copies")'));
  assert.ok(result.text.includes('fetch(`/api/my-teams/channels?id=${id}`)'));
  // endpoint do próprio app (mesmo ainda sem prefixo) é prefixado uma vez
  assert.ok(result.text.includes("fetch('/api/my-teams/other/route')"));
  // já prefixado e URL externa continuam intactos
  assert.ok(!result.text.includes('/api/my-teams/my-teams/'));
  assert.ok(result.text.includes("fetch('https://example.com/api/teams')"));
  assert.ok(result.text.includes("const doc = 'veja /api/teams na docs'"));

  const second = prefixApiPaths(result.text, 'my-teams');
  assert.equal(second.count, 0);
  assert.equal(second.text, result.text);
});

test('namespaceStorageKeys isola localStorage/sessionStorage sem duplicar', () => {
  const source = `
    localStorage.getItem('vgc_selected_combo_teams');
    window.localStorage.getItem("vgc_pokemon_copies");
    localStorage.setItem('vgc_full_teams_json', data);
    localStorage.removeItem('vgc_custom_teams');
    sessionStorage['vgc_session'];
    localStorage.getItem('my-teams:vgc_selected_combo_teams');
    const notStorage = readItem('vgc_other');
  `;
  const result = namespaceStorageKeys(source, 'my-teams');
  assert.equal(result.count, 5);
  assert.deepEqual(result.keys, [
    'vgc_selected_combo_teams',
    'vgc_pokemon_copies',
    'vgc_full_teams_json',
    'vgc_custom_teams',
    'vgc_session',
  ]);
  assert.ok(result.text.includes("localStorage.getItem('my-teams:vgc_selected_combo_teams')"));
  assert.ok(result.text.includes('window.localStorage.getItem("my-teams:vgc_pokemon_copies")'));
  assert.ok(result.text.includes("localStorage.setItem('my-teams:vgc_full_teams_json', data)"));
  assert.ok(result.text.includes("localStorage.removeItem('my-teams:vgc_custom_teams')"));
  assert.ok(result.text.includes("sessionStorage['my-teams:vgc_session']"));
  assert.ok(result.text.includes("readItem('vgc_other')"));

  const second = namespaceStorageKeys(result.text, 'my-teams');
  assert.equal(second.count, 0);
  assert.equal(second.text, result.text);
});

test('applyFrontendCodemods adapta somente arquivos de frontend e é idempotente', async () => {
  const dir = await makeTempDir();
  const appDir = path.join(dir, 'app');
  try {
    await createFixtureApp(appDir, { slug: 'alpha' });

    const first = await applyFrontendCodemods(appDir, {
      slug: 'alpha',
      frontendDirs: ['src'],
    });
    assert.equal(first.apiReplacements, 2);
    assert.deepEqual(first.storageKeys, [
      'vgc_pokemon_copies',
      'vgc_selected_combo_teams',
      'vgc_session',
    ]);
    assert.ok(first.filesChanged.includes('src/app.js'));
    assert.ok(!first.filesChanged.some((file) => file.startsWith('api/')));

    const appJs = await readFile(path.join(appDir, 'src', 'app.js'), 'utf8');
    assert.ok(appJs.includes("fetch('/api/alpha/hello')"));
    // template literal com crase foi prefixado
    assert.ok(appJs.includes('`/api/alpha/items?id=${encodeURIComponent(id)}`'));
    // endpoint já correto e URLs externas preservados
    assert.ok(appJs.includes("fetch('/api/alpha/hello')"));
    assert.ok(appJs.includes("fetch('https://example.com/api/not-rewritten')"));
    assert.ok(appJs.includes('fetch("https://example.com/api/other")'));
    // storage isolado
    assert.ok(appJs.includes("localStorage.getItem('alpha:vgc_selected_combo_teams')"));
    assert.ok(appJs.includes('window.localStorage.getItem("alpha:vgc_pokemon_copies")'));
    assert.ok(appJs.includes("sessionStorage['alpha:vgc_session']"));
    assert.ok(appJs.includes("localStorage.setItem('alpha:vgc_selected_combo_teams', value)"));

    const apiFile = await readFile(path.join(appDir, 'api', 'hello.ts'), 'utf8');
    assert.ok(apiFile.includes("describeEnv('FIXTURE_ECHO')"));
    assert.ok(!apiFile.includes('alpha:vgc_'));

    const second = await applyFrontendCodemods(appDir, { slug: 'alpha', frontendDirs: ['src'] });
    assert.equal(second.apiReplacements, 0);
    assert.equal(second.storageKeys.length, 0);
    assert.deepEqual(second.filesChanged, []);
  } finally {
    await cleanupTempDir(dir);
  }
});
