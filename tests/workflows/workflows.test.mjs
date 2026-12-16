import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { ROOT } from '../helpers/fixtures.mjs';

async function readWorkflow(name) {
  return readFile(path.join(ROOT, '.github', 'workflows', name), 'utf8');
}

test('workflow de CI roda testes unitários, build real, verify e integração', async () => {
  const ci = await readWorkflow('ci.yml');
  assert.match(ci, /on:\s*\n\s*push:/);
  assert.match(ci, /pull_request:/);
  assert.match(ci, /workflow_dispatch:/);
  assert.match(ci, /branches:\s*\[main\]/);
  assert.match(ci, /node-version:\s*22/);
  assert.match(ci, /npm ci/);
  assert.match(ci, /npm run test:unit/);
  assert.match(ci, /npm run build/);
  assert.match(ci, /npm run verify/);
  assert.match(ci, /npm test/);
  assert.match(ci, /HUB_REAL_TEST/);
  assert.match(ci, /^permissions:\s*\n\s*contents: read/m);
});

test('workflow de auto-deploy usa poll a cada 30 min e só aciona o hook quando muda', async () => {
  const poll = await readWorkflow('poll-deploy.yml');
  assert.match(poll, /schedule:/);
  assert.match(poll, /cron:\s*"\*\/30 \* \* \* \*"/);
  assert.match(poll, /workflow_dispatch:/);
  assert.match(poll, /node scripts\/poll-deploy\.mjs/);
  assert.match(poll, /vars\.HUB_URL/);
  assert.match(poll, /secrets\.DEPLOY_HOOK_URL/);
  assert.match(poll, /HUB_URL/);
  assert.match(poll, /DEPLOY_HOOK_URL/);
  assert.match(poll, /set -e|exit 1/);
  // permissões mínimas: só ler o próprio repositório
  assert.match(poll, /permissions:\s*\n\s*contents: read/);
  assert.ok(!/contents:\s*write/.test(poll));
});

test('scripts package.json cobrem build, verify, preview, poll e testes', async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.scripts.build.includes('scripts/build.mjs'));
  assert.ok(pkg.scripts.verify.includes('scripts/verify-output.mjs'));
  assert.ok(pkg.scripts.preview.includes('scripts/serve-output.mjs'));
  assert.ok(pkg.scripts['poll-deploy'].includes('scripts/poll-deploy.mjs'));
  assert.ok(pkg.scripts.test.includes('tests/unit'));
  assert.ok(pkg.scripts.test.includes('tests/integration'));
  assert.ok(pkg.scripts.test.includes('tests/workflows'));
  // Wrapper portátil: Node 22 não aceita diretórios como argumento do --test.
  assert.ok(pkg.scripts.test.includes('scripts/run-tests.mjs'));
  assert.ok(pkg.scripts['test:unit'].includes('scripts/run-tests.mjs'));
  assert.ok(pkg.scripts['test:integration'].includes('scripts/run-tests.mjs'));
  assert.ok(pkg.devDependencies.esbuild);
  assert.ok(pkg.devDependencies['playwright-core']);
});

test('vercel.json delega o build ao Hub sem framework de frontend', async () => {
  const vercel = JSON.parse(await readFile(path.join(ROOT, 'vercel.json'), 'utf8'));
  assert.equal(vercel.framework, null);
  assert.equal(vercel.buildCommand, 'npm run build');
  assert.equal(vercel.outputDirectory, null);
  assert.equal(vercel.installCommand, 'npm ci');
});

test('documentação cobre ambiente prefixado, limitações e adição de site', async () => {
  const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
  for (const needle of [
    'MY_TEAMS_UPSTASH_REDIS_REST_URL',
    'CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL',
    'TOP_TEAMS_UPSTASH_REDIS_REST_URL',
    'CRON_SECRET',
    'DEPLOY_HOOK_URL',
    'HUB_URL',
    'my-teams',
    'channel-teams',
    'top-teams',
    'Hobby',
  ]) {
    assert.ok(readme.includes(needle), `README deve mencionar ${needle}`);
  }
  const envExample = await readFile(path.join(ROOT, '.env.example'), 'utf8');
  for (const prefix of ['MY_TEAMS_', 'CHANNEL_TEAMS_', 'TOP_TEAMS_']) {
    assert.ok(envExample.includes(prefix), `.env.example deve documentar ${prefix}`);
  }
  const arch = await readFile(path.join(ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  assert.match(arch, /Build Output API/i);
  assert.match(arch, /ffmpeg|frames/i);
  const adding = await readFile(path.join(ROOT, 'docs', 'ADDING-A-SITE.md'), 'utf8');
  assert.match(adding, /hub\.config\.mjs/);
});
