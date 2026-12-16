import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { prepareSource, sourceOverrideEnvName } from '../../scripts/lib/source.mjs';
import { pathExists } from '../../scripts/lib/fs.mjs';
import { makeTempDir, cleanupTempDir, writeFixtureFile } from '../helpers/fixtures.mjs';

test('sourceOverrideEnvName gera HUB_SOURCE_<SLUG>', () => {
  assert.equal(sourceOverrideEnvName('my-teams'), 'HUB_SOURCE_MY_TEAMS');
  assert.equal(sourceOverrideEnvName('channel-teams'), 'HUB_SOURCE_CHANNEL_TEAMS');
  assert.equal(sourceOverrideEnvName('top-teams'), 'HUB_SOURCE_TOP_TEAMS');
});

test('prepareSource clona repositório git e registra o commit', async () => {
  const dir = await makeTempDir();
  try {
    const repoDir = path.join(dir, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'README.md'), '# fixture\n', 'utf8');
    const git = (args) => {
      const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return result.stdout.trim();
    };
    git(['init', '-b', 'main']);
    git(['add', 'README.md']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);
    const head = git(['rev-parse', 'HEAD']);

    const vendorDir = path.join(dir, 'vendor');
    const site = {
      slug: 'demo',
      repo: pathToFileURL(repoDir).href,
      branch: 'main',
    };
    const source = await prepareSource(site, { vendorDir, rootDir: dir });
    assert.equal(source.source, 'git');
    assert.equal(source.commit, head);
    assert.equal(source.dir, path.join(vendorDir, 'demo'));
    const normalize = (text) => text.replaceAll('\r\n', '\n');
    assert.equal(normalize(await readFile(path.join(source.dir, 'README.md'), 'utf8')), '# fixture\n');
    assert.ok(await pathExists(path.join(source.dir, '.git')));

    // Deve substituir uma cópia anterior do mesmo slug (não usar cache velho).
    await writeFile(path.join(repoDir, 'README.md'), '# fixture v2\n', 'utf8');
    git(['add', 'README.md']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'v2']);
    const head2 = git(['rev-parse', 'HEAD']);
    const source2 = await prepareSource(site, { vendorDir, rootDir: dir });
    assert.notEqual(source2.commit, head);
    assert.equal(source2.commit, head2);
    assert.equal(normalize(await readFile(path.join(source2.dir, 'README.md'), 'utf8')), '# fixture v2\n');
  } finally {
    await cleanupTempDir(dir);
  }
});

test('prepareSource clona branch específica do repositório', async () => {
  const dir = await makeTempDir();
  try {
    const repoDir = path.join(dir, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'README.md'), 'main\n', 'utf8');
    const git = (args) => {
      const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return result.stdout.trim();
    };
    git(['init', '-b', 'main']);
    git(['add', 'README.md']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);
    git(['checkout', '-b', 'release']);
    await writeFile(path.join(repoDir, 'README.md'), 'release\n', 'utf8');
    git(['add', 'README.md']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'release']);
    git(['checkout', 'main']);

    const vendorDir = path.join(dir, 'vendor');
    const source = await prepareSource(
      { slug: 'demo', repo: pathToFileURL(repoDir).href, branch: 'release' },
      { vendorDir, rootDir: dir },
    );
    assert.equal(
      (await readFile(path.join(source.dir, 'README.md'), 'utf8')).replaceAll('\r\n', '\n'),
      'release\n',
    );
  } finally {
    await cleanupTempDir(dir);
  }
});

test('prepareSource com HUB_SOURCE_<SLUG> copia checkout local sem lixo', async () => {
  const dir = await makeTempDir();
  try {
    const repoDir = path.join(dir, 'repo');
    await writeFixtureFile(path.join(repoDir, 'package.json'), '{"name":"local"}');
    await writeFixtureFile(path.join(repoDir, 'src', 'main.ts'), 'export {};');
    await writeFixtureFile(path.join(repoDir, 'node_modules', 'x', 'index.js'), 'x');
    await writeFixtureFile(path.join(repoDir, 'dist', 'index.html'), 'x');
    await writeFixtureFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main');

    const vendorDir = path.join(dir, 'vendor');
    const site = { slug: 'demo', repo: 'https://github.com/example/demo', branch: 'main' };
    const local = await prepareSource(site, {
      vendorDir,
      rootDir: dir,
      env: { HUB_SOURCE_DEMO: repoDir },
    });
    assert.equal(local.source, 'local');
    assert.equal(local.commit, 'local');
    assert.ok(await pathExists(path.join(local.dir, 'src', 'main.ts')));
    assert.equal(await pathExists(path.join(local.dir, 'node_modules')), false);
    assert.equal(await pathExists(path.join(local.dir, 'dist')), false);
    assert.equal(await pathExists(path.join(local.dir, '.git')), false);

    // original nunca é alterado/copiado por cima
    assert.ok(await pathExists(path.join(repoDir, 'src', 'main.ts')));
    assert.ok(await pathExists(path.join(repoDir, 'node_modules', 'x', 'index.js')));

    await assert.rejects(
      () =>
        prepareSource(site, {
          vendorDir,
          rootDir: dir,
          env: { HUB_SOURCE_DEMO: path.join(dir, 'nao-existe') },
        }),
      /inexistente/i,
    );
  } finally {
    await cleanupTempDir(dir);
  }
});

test('prepareSource lança erro claro quando clone falha', async () => {
  const dir = await makeTempDir();
  try {
    await assert.rejects(
      () =>
        prepareSource(
          { slug: 'demo', repo: pathToFileURL(path.join(dir, 'nao-existe')).href, branch: 'main' },
          { vendorDir: path.join(dir, 'vendor'), rootDir: dir },
        ),
      /falha ao clonar/i,
    );
  } finally {
    await cleanupTempDir(dir);
  }
});
