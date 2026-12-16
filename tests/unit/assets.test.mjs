import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  rewritePublicAssetUrlsInText,
  findUnprefixedPublicRefs,
  rewritePublicAssetUrls,
} from '../../scripts/lib/assets.mjs';
import { makeTempDir, cleanupTempDir, writeFixtureFile } from '../helpers/fixtures.mjs';

test('rewritePublicAssetUrlsInText prefixa URLs de public/ uma única vez', () => {
  const html = [
    '<meta property="og:image" content="/og-image.png">',
    '<meta name="twitter:image" content="/og-image.png">',
    '<link rel="icon" href="/favicon.svg">',
    '<img src="/og-image.png">',
    '<a href="/top-teams/">externo</a>',
    '<img src="https://cdn.example.com/og-image.png">',
    '<img src="/other.png">',
    '<style>.x{background:url(/og-image.png)}</style>',
  ].join('\n');

  const result = rewritePublicAssetUrlsInText(html, 'top-teams', ['og-image.png', 'favicon.svg']);
  assert.equal(result.replacements, 5);
  assert.deepEqual(result.files.sort(), ['favicon.svg', 'og-image.png']);
  assert.ok(result.text.includes('content="/top-teams/og-image.png"'));
  assert.ok(result.text.includes('href="/top-teams/favicon.svg"'));
  assert.ok(result.text.includes('url(/top-teams/og-image.png)'));
  assert.ok(result.text.includes('src="https://cdn.example.com/og-image.png"'));
  assert.ok(result.text.includes('src="/other.png"'));
  assert.ok(result.text.includes('href="/top-teams/"'));

  const again = rewritePublicAssetUrlsInText(result.text, 'top-teams', ['og-image.png', 'favicon.svg']);
  assert.equal(again.replacements, 0);
  assert.equal(again.text, result.text);
  assert.deepEqual(findUnprefixedPublicRefs(result.text, ['og-image.png', 'favicon.svg']), []);
  assert.deepEqual(findUnprefixedPublicRefs(html, ['og-image.png', 'favicon.svg']), [
    'og-image.png',
    'favicon.svg',
  ]);
});

test('findUnprefixedPublicRefs não confunde sufixos/prefixos de outros arquivos', () => {
  const text = '/logo.svg /mylogo.svg /logo.svg.bak /my-logo.svg /logo.svg?x=1';
  assert.deepEqual(findUnprefixedPublicRefs(text, ['logo.svg']), ['logo.svg']);
  const fixed = rewritePublicAssetUrlsInText(text, 'app', ['logo.svg']);
  assert.equal(fixed.replacements, 2);
  assert.ok(fixed.text.includes('/app/logo.svg'));
  assert.ok(fixed.text.includes('/mylogo.svg'));
  assert.ok(fixed.text.includes('/logo.svg.bak'));
  assert.ok(fixed.text.includes('/my-logo.svg'));
  assert.ok(fixed.text.includes('/app/logo.svg?x=1'));
});

test('rewritePublicAssetUrls percorre html/css/js e ignora binários', async () => {
  const dir = await makeTempDir();
  try {
    await writeFixtureFile(
      path.join(dir, 'index.html'),
      '<meta content="/social-card.svg"><link href="/icons.svg">',
    );
    await writeFixtureFile(path.join(dir, 'assets', 'app.js'), 'const a = "/icons.svg"; const b = "/x.png";');
    await writeFixtureFile(path.join(dir, 'assets', 'app.css'), '.x{background:url("/social-card.svg")}');
    await writeFixtureFile(path.join(dir, 'assets', 'logo.svg'), '<svg>"/social-card.svg"</svg>');
    await writeFixtureFile(path.join(dir, 'robots.txt'), 'User-agent: *');

    const result = await rewritePublicAssetUrls({
      dir,
      slug: 'top-teams',
      publicFiles: ['social-card.svg', 'icons.svg'],
    });
    const byFile = Object.fromEntries(result.filesChanged.map((file) => [file, true]));
    assert.ok(byFile['index.html']);
    assert.ok(byFile['assets/app.js']);
    assert.ok(byFile['assets/app.css']);
    assert.equal(byFile['assets/logo.svg'], undefined);
    assert.equal(result.replacements, 4);

    const html = await readFile(path.join(dir, 'index.html'), 'utf8');
    assert.ok(html.includes('/top-teams/social-card.svg'));
    assert.ok(html.includes('/top-teams/icons.svg'));

    const second = await rewritePublicAssetUrls({
      dir,
      slug: 'top-teams',
      publicFiles: ['social-card.svg', 'icons.svg'],
    });
    assert.equal(second.replacements, 0);
    assert.deepEqual(second.filesChanged, []);
  } finally {
    await cleanupTempDir(dir);
  }
});
