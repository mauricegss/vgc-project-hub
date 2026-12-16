# Arquitetura do VGC Project Hub

Este documento descreve como o Hub integra três aplicações Vite independentes em **um único projeto Vercel**, sem copiar código permanentemente, usando a **Build Output API (v3)**.

## 1. Princípios

1. **Um projeto de hospedagem só**: o projeto Vercel `vgc-project-hub` publica landing, os três apps e as três APIs.
2. **Três repositórios independentes**: `vgc-my-teams`, `vgc-channel-teams` e `vgc-top-teams` continuam com o seu próprio código, dependências, lockfile, pipeline e banco Upstash. O Hub nunca altera os originais.
3. **Integração só no build**: o Hub clona cada repositório em `vendor/<slug>/` (ignorado pelo Git), aplica patches/adapters idempotentes na cópia temporária, compila e descarta o resultado intermediário. O repositório do Hub contém apenas scripts, registro, templates da landing, testes e documentação.
4. **Isolamento de rotas, APIs, dados e segredos**:
   - rotas: `/<slug>/` e `/api/<slug>/*`;
   - dados: um banco Upstash Redis por app, com URL/token próprios;
   - segredos: cada função só vê as variáveis do próprio prefixo (banner de ambiente) e nunca as de outro app.
5. **R$ 0**: Vercel Hobby (build e funções), GitHub Actions grátis e Upstash Redis grátis. Os limites do Hobby são tratados no registro e no `verify`, não escondidos.

## 2. Fluxo do build (`scripts/build.mjs`)

```
npm run build (Vercel: buildCommand) 
   │
   ├─ loadRegistry(hub.config.mjs)          valida e normaliza o registro
   ├─ emptyDir(.vercel/output)              static/, functions/ e config.json
   │
   ├─ para cada site com status "live", na ordem do registro:
   │    1. prepareSource()                  git clone --depth 1 --branch <branch> → vendor/<slug>/
   │                                        (ou copia HUB_SOURCE_<SLUG> local sem lixo)
   │    2. applyFrontendCodemods()          prefixa /api/ e isola localStorage/sessionStorage
   │    3. buildSiteApp()                   npm ci/install + build original com --base=/<slug>/
   │    4. copia dist/ → static/<slug>/
   │    5. rewritePublicAssetUrls()         prefixa referências a arquivos de public/ (og:image etc.)
   │    6. buildEndpointFunctions()         descobre api/**, empacota cada endpoint com esbuild,
   │                                        escreve functions/api/<slug>/<rota>.func/ + .vc-config.json
   │
   ├─ generateHubStatic()                   landing (hub/), 404.html, _hub/*, /hub-manifest.json
   ├─ buildOutputConfig()                   config.json: rotas + crons
   └─ verifyOutput()                        validação completa (também via `npm run verify`)
```

O build é determinístico em relação ao commit: o SHA completo de cada repositório clonado é gravado em `builtSites[*].commit` e publicado em `/hub-manifest.json`, que é a fonte usada pelo auto-deploy para saber se algo mudou.

### 2.1 Registro (`hub.config.mjs`)

O registro é um módulo ESM (`export default { hub, defaults, sites }`) carregado por `scripts/lib/registry.mjs` via `import()` (com query de cache busting). `normalizeRegistry`:

- preenche padrões (`branch: main`, `node: nodejs22.x`, `maxDuration: 60`, `frontendDirs: ['src']`, `distDir: dist`, `apiDir: api`, `install: auto`, `buildArgs: ['--base={base}']`);
- valida slugs (minúsculos, hífen, únicos, não reservados como `api`, `_hub`, `assets`), status (`live` | `soon`), ícone/accent, repo obrigatório para `live`;
- valida `env.provide`/`env.share`/`env.isolate` (nomes de variável), `publicEnv` (só `VITE_*`), `maxDuration` (1..300 no Hobby), `crons` (expressão diária válida: ≤ 1x/dia, no máximo 2 crons no projeto, caminho dentro de `/api/<slug>/`), `legacyPaths` (regex PCRE-válida, destino começando com `/`, sem dois sites reivindicando o mesmo caminho), `external` e `api.endpoints`.

O registro real está descrito no próprio arquivo; para adicionar um quarto site, veja [ADDING-A-SITE.md](ADDING-A-SITE.md).

### 2.2 Fonte: clone ou override local (`scripts/lib/source.mjs`)

- **Git**: `git clone --quiet --depth 1 --branch <branch> --single-branch <repo> <vendor>/<slug>`, depois `git rev-parse HEAD` para o commit. Uma cópia anterior do mesmo slug é removida antes do clone.
- **Local** (`HUB_SOURCE_<SLUG_EM_MAIÚSCULAS>`): copia o checkout local para `vendor/<slug>/` ignorando `.git`, `node_modules`, `dist`, `.vercel`, `.frames`, `.local-store.json` e o próprio `vendor/`. O commit publicado vira `local`. É usado para desenvolvimento offline e nos testes de fixture.
- Repositórios precisam ser públicos (sem credenciais no CI/Vercel).

### 2.3 Codemod de frontend (`scripts/lib/codemod.mjs`)

Aplicado **somente** aos arquivos de código em `frontendDirs` (padrão `src/`), nunca em `api/` ou `lib/`:

- `prefixApiPaths(source, slug)`: prefixa chamadas `'/api/...'`, `"/api/..."` e template literals `` `/api/...` `` para `/api/<slug>/...`, ignorando URLs externas (`https://...`) e textos sem aspas de código. Já prefixado não é duplicado; templates de outros apps/endpoints são prefixados normalmente. O resultado é idempotente (`count: 0` na segunda passada).
- `namespaceStorageKeys(source, slug)`: prefixa chaves de `localStorage`/`sessionStorage` (`localStorage.getItem('vgc_...')`, `window.localStorage.setItem("vgc_...", ...)`, `sessionStorage['vgc_...']`) para `<slug>:<chave>`. O `my-teams` usa `vgc_*`; `channel-teams` e `top-teams` não usam storage local. Chaves já prefixadas não são duplicadas.

O codemod também devolve relatório (`apiReplacements`, `storageKeys`, `filesChanged`) que vai para o `report` interno do build/testes. Isso permite testar que as chamadas de API e o storage estão isolados sem alterar os repositórios originais.

### 2.4 Build do app original (`scripts/build.mjs`)

- Instalação: `npm ci --no-audit --no-fund` quando `install === 'ci'` ou (`auto` e existe `package-lock.json`); senão `npm install`.
- Build: `npm run build -- --base=/<slug>/` (ou `buildCommand` customizado). O Vite gera assets com prefixo do site (`/<slug>/assets/...`) e respeita a base em `import.meta.env.BASE_URL`.
- Saída esperada: `<distDir>/index.html`; a pasta `dist` é copiada para `.vercel/output/static/<slug>/`.
- Observação: o `my-teams` tem um `build` próprio via `vite build`; o `--base` é repassado corretamente ao Vite por todos os três apps.

### 2.5 Assets de `public/`

Arquivos de `public/` copiados pelo Vite para `dist/` são referenciados no HTML/CSS/JS por caminhos absolutos (`/favicon.svg`, `/og-image.png`, `/icons.svg`). O build refaz esses caminhos para `/<slug>/<arquivo>` somente nos arquivos de `static/<slug>/` (HTML/CSS/JS/SVG-texto; binários não são lidos):

- `rewritePublicAssetUrlsInText` casa o caminho exato do arquivo (evita confundir `/logo.svg` com `/mylogo.svg` ou `/logo.svg.bak`), preservando query string e URLs externas;
- a lista de arquivos públicos vem de `public/` do checkout de origem;
- o `verify` procura referências remanescentes sem prefixo em HTML e bundles.

Exemplo real: `top-teams` referencia `/og-image.png` em `og:image`/`twitter:image`; no Hub vira `/top-teams/og-image.png`.

### 2.6 Endpoints → funções Vercel (`scripts/lib/endpoints.mjs`, `scripts/lib/functions.mjs`)

- `discoverEndpoints` percorre `<siteDir>/api` recursivamente e aceita `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`; ignora arquivos que começam com `_` e não são handlers (ex.: `types.d.ts`, `.json`, `.md`). `index` vira o endpoint da pasta (`events/index.ts` → `events`). Parâmetros dinâmicos `[slug]` viram `:slug` e não podem ser catch-all (`[...x]`) nem repetidos.
- Cada app tem **uma única função roteadora** em `.vercel/output/functions/api/<slug>/__router.func/` (o plano Hobby limita a 12 funções serverless por deployment; um `.func` por endpoint estouraria o limite ao adicionar auth):
  - `index.mjs`: bundle ESM gerado com **esbuild** (`platform: node`, `format: esm`, `target: node22`, `bundle: true`) com um entrypoint sintético que importa todos os handlers de `api/` do app e despacha pelo token em `req.query.__vgc_route` (removendo essa query interna antes de chamar o handler original);
  - `.vc-config.json`: `runtime: "nodejs22.x"`, `handler: "index.mjs"`, `launcherType: "Nodejs"`, `shouldAddHelpers: true`, `maxDuration` = maior `maxDuration` entre os endpoints do app (ex.: 300s no channel-teams por causa do sync; 60s nos demais);
  - `node_modules/`: dependências marcadas em `external` (ex.: `ffmpeg-static` no channel-teams) são copiadas para dentro da função do app que as importa, com suas dependências transitivas; o resto é empacotado.
- O primeiro trecho do bundle é o **banner de isolamento de ambiente** (ver 2.7), que executa antes de qualquer import/código do app.
- Nomes de função não colidem entre apps porque o caminho inclui o slug (`functions/api/<slug>/__router.func`); o `verify` conta as funções geradas e falha acima de 12.
- Rotas no `config.json`: ver seção 3.

### 2.7 Isolamento de ambiente (`scripts/lib/env.mjs`)

O problema: na Vercel, **todas** as variáveis do projeto chegam a **todas** as funções. Os apps originais leem nomes canônicos (`process.env.UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `CRON_SECRET`, `SEED_SECRET`, `DEBUG_FRAMES` etc.). Se o Hub cadastrasse esses nomes diretamente, um app usaria o banco/segredo do outro.

Solução em duas camadas:

1. **Convenção de prefixos**: no projeto Vercel só existem variáveis prefixadas (`MY_TEAMS_*`, `CHANNEL_TEAMS_*`, `TOP_TEAMS_*`) e as compartilhadas explicitamente (`CRON_SECRET`).
2. **Banner de ambiente por função** (`buildEnvBanner(computeSiteEnv(site, registry))`):

   - `managedEnvNames(registry)` reúne todos os nomes gerenciados: canônicos fornecidos por qualquer site, `KV_*`/`UPSTASH_*`/`REDIS_URL` (fallbacks usados pelos apps), `env.isolate`, e os compartilhados. Nada disso fica disponível "cru" por padrão.
   - `computeSiteEnv(site, registry)` retorna `{ prefix, provide, share, remove, foreignPrefixes }`:
     - `provide`: para cada nome canônico em `site.env.provide`, `{ name, envVar: '<PREFIXO><NOME>', fallbackEnvVars, sources }` (ex.: `UPSTASH_REDIS_REST_URL` ← `MY_TEAMS_UPSTASH_REDIS_REST_URL`, com fallback opcional para aliases de integração como `MY_TEAMS_KV_REST_API_URL` e `KV_REST_API_URL`, nesta ordem);
     - `share`: nomes compartilhados (`CRON_SECRET`) que permanecem intactos;
     - `remove`: todos os nomes gerenciados (incluindo aliases) que **não** são `provide` nem `share` do site (inclui o `SEED_SECRET` canônico para o top-teams, pois ele é republicado a partir de `TOP_TEAMS_SEED_SECRET`; e `UPSTASH_*` para o my-teams etc.);
     - `foreignPrefixes`: prefixos dos outros sites.
   - O banner, uma IIFE no topo do bundle:
     1. captura os valores `process.env[prefix + name]` (e dos aliases `fallbackEnvVars`, se o primeiro estiver vazio) dos `provide` antes de qualquer alteração;
     2. apaga de `process.env` os nomes em `remove` (inclusive `KV_*`, `KV_URL`, `REDIS_URL`);
     3. apaga todas as chaves que começam com o próprio prefixo e com prefixos de outros sites (segredos prefixados nunca ficam expostos ao código do app);
     4. publica os nomes canônicos dos `provide` com os valores capturados — ou apaga o nome canônico se nenhuma fonte existir (um app nunca herda valor antigo de outro app);
     5. mantém as compartilhadas (`share`) e variáveis não gerenciadas (ex.: `PATH`).
   - Dessa forma o código original roda sem alterações de API: `process.env.UPSTASH_REDIS_REST_URL` contém o banco daquele app; `process.env.CRON_SECRET` contém o segredo compartilhado (channel-teams e top-teams); `process.env.SEED_SECRET` contém `TOP_TEAMS_SEED_SECRET` (ou não existe → rota desabilitada com 503). Quando o único Upstash Free do Marketplace está conectado ao projeto, os apps usam o fallback `KV_REST_API_*` no mesmo banco físico, mas com namespaces de chave distintos: autenticação (`vgc_auth_*`, compartilhada por my-teams/channel-teams), `vgc_my_teams:<usuario>:*`, `vgc_channel:<usuario>:*` e `vgc-top-teams:v1:*`. Cadastrar `*_UPSTASH_REDIS_REST_*` tem prioridade; nesse caso `my-teams` e `channel-teams` devem apontar para o mesmo banco para manter SSO e contas visíveis ao cron do channel-teams.

Os testes unitários (`tests/unit/env.test.mjs`), de fixture (`fixture-hub.test.mjs`), de output real (`real-sites.test.mjs`) e de navegador cobrem: banco certo por app, remoção de valores canônicos "envenenados", preservação de `CRON_SECRET`, `SEED_SECRET` ausente → 503, e nenhuma variável prefixada sobrando dentro da função.

**Limite importante**: o isolamento é feito por prefixo + banner no **código das funções**. Não é um isolamento de plataforma por função; nunca cadastre segredos em nomes canônicos ou em `VITE_*` (que vão para o navegador). A Vercel não oferece variáveis por função no Hobby sem projeto separado.

### 2.8 Landing do Hub, 404 e manifesto (`scripts/lib/landing.mjs`, `hub/`)

- `hub/index.html` é um template de produto com placeholders (`{{HUB_NAME}}`, `{{HUB_TAGLINE}}`, `{{HUB_DESCRIPTION}}`, `{{CARDS}}`, `{{YEAR}}`, `{{VERSION}}`, `{{SITE_COUNT}}`).
- `renderCard` gera cards compactos (sem tags de stack): para sites `live`, um link `href="/<slug>/"` com ícone SVG, título, tagline, descrição curta, seta e `accent`/`--i`; para sites `soon`, um card "Em breve" sem link.
- `hub/404.html` é o 404 do Hub (usado por rotas `status: 404`), também compacto.
- `hub/assets/styles.css`, `landing.js` e `favicon.svg` são copiados para `static/_hub/`. A landing usa layout centralizado que cabe em uma tela no desktop (sem rolagem desnecessária), tipografia de produto e `prefers-reduced-motion`; `landing.js` só destaca o card sob o ponteiro.
- `hub-manifest.json` publica: `manifestVersion`, `hub` (nome/versão/tagline/descrição), `generatedAt` e `sites` (slug, status, título, repo, commit/builtAt para live, env provide/share, endpoints com caminho/dynamic/params/maxDuration, crons). É consumido pelo poll-deploy e útil para diagnóstico/health.
- Tudo é HTML/CSS/JS sem dependências (sem build de frontend para o Hub).

### 2.9 Verificação (`scripts/lib/verify.mjs`)

`verifyOutput` roda ao final do build e no script `verify`; valida o output contra o registro:

- `config.json` versão 3, ordem das rotas (redirects, APIs e legados antes de `filesystem`; fallbacks SPA e 404 depois), regex de API válidas e dentro de `/api/<slug>/`, crons presentes e dentro dos limites Hobby;
- arquivos estáticos de cada site (`index.html`, assets referenciados existem, `static/<slug>/` presente), ausência de referências a `/api/...` sem prefixo do site nos bundles/HTML, ausência de referências a `public/` sem prefixo;
- funções: uma `.func` roteadora por app em `functions/api/<slug>/__router.func`, `index.mjs`, `.vc-config.json` com runtime/handler/helpers, `maxDuration` ≤ 300, tamanho total ≤ 250 MB e total de funções ≤ 12 (limite Hobby);
- landing/404/manifest presentes e sem placeholders; `_hub/*` presentes;
- relatório de codemod (contagem de chamadas prefixadas/chaves isoladas) quando disponível.

Falhas produzem mensagens claras com o site/arquivo afetado.

### 2.10 Autenticação e dados por pessoa (nos repositórios originais)

O Hub não implementa login: ele apenas publica as APIs e os frontends que já vêm do `vgc-my-teams` e do `vgc-channel-teams`. O `vgc-top-teams` permanece público.

- **Onde está**: em cada um dos dois repositórios originais, `api/_auth.ts` concentra contas/sessões e handlers (`handleRegister`, `handleLogin`, `handleLogout`, `handleMe`, `handlePassword`), e `api/auth/{register,login,logout,me,password}.ts` são wrappers finos (`export { default }`). No build, `discoverEndpoints` ignora `_auth.ts` (prefixo `_`) e publica os wrappers como `/api/<slug>/auth/*`; o codemod prefixa `fetch('/api/auth/...')` no frontend para `/api/<slug>/auth/...`.
- **Contas**: usuário normalizado em minúsculas (3–32 caracteres, `[a-z0-9][a-z0-9._-]*`), senha mínima de 8 caracteres com `scrypt` + sal aleatório. Chaves `vgc_auth_user:<usuario>` (criadas com `NX` para evitar corrida) e índice `vgc_auth_users` (lido pelo cron do `channel-teams` via `listUsernames()`). Sem Upstash configurado, `_auth.ts` cai em memória apenas para desenvolvimento local.
- **Sessões**: token aleatório de 32 bytes em cookie `vgc_session` (`HttpOnly; SameSite=Lax; Path=/; Max-Age=30d` e `Secure` em produção/HTTPS). Chave `vgc_auth_session:<token>` com expiração de 30 dias; logout remove a chave e zera o cookie. Como o cookie vale para o domínio inteiro, dois apps que leem o mesmo banco `vgc_auth_*` dão SSO automático.
- **Dados por conta**: as APIs de dados dos apps chamam `requireUser(req, res)` e usam `user.username` como namespace — `my-teams` em `vgc_my_teams:<usuario>:teams|copies`, `channel-teams` em `vgc_channel:<usuario>:channels|teams|favorites|meta|seen_videos|sync_lock`. O lock de sync do `channel-teams` também é por conta.
- **Migração legada**: `LEGACY_OWNER = 'mauricegss'`. Na primeira leitura de cada chave pelo dono, `my-teams` copia `vgc_teams`/`vgc_copies` para `vgc_my_teams:mauricegss:*`; `channel-teams` copia `vgc_new_*` para `vgc_channel:mauricegss:*`. A cópia é não destrutiva (chaves antigas permanecem) e só ocorre para a conta `mauricegss`; outras contas começam vazias. A conta do dono deve ser criada antes de expor o endereço.
- **Frontend**: `src/components/AuthGate.tsx` (login/cadastro, verificação de sessão via `/api/auth/me`, menu de conta com alterar senha e sair) é importado pelo `App.tsx` de cada app; o `App.tsx` foi separado em um componente interno (`TeamSpace` no my-teams, `ChannelSpace` no channel-teams) que recebe `user`/`onLogout`.
- **Cron do channel-teams**: `GET /api/channel-teams/sync` (Bearer `CRON_SECRET`) itera `listUsernames()` e roda `runSync(username)` para cada conta com canais; `POST /api/channel-teams/sync` roda `runSync(user.username)` da sessão.
- **Testes**: `tests/integration/real-sites.test.mjs` cobre register/login/logout/me/password, validações, isolamento entre contas, migração legada e lock/cron por usuário; `tests/integration/browser.test.mjs` cobre a tela de login e o fluxo autenticado. O Upstash falso tem um banco por app, então nos testes cada app registra suas contas separadamente; em produção o fallback `KV_*` compartilhado mantém SSO entre my-teams e channel-teams.

## 3. Rotas (`scripts/lib/routes.mjs`)

O `config.json` gerado segue as fases da Build Output API:

1. **Antes de `filesystem`**:
   - redirects `308` de `/<slug>` → `/<slug>/`;
   - rotas de API por site: estáticas primeiro (`{ src: '^/api/<slug>/<rota>/?$', dest: '/api/<slug>/__router?__vgc_route=<token>' }`), depois dinâmicas com grupo nomeado (`{ src: '^/api/top-teams/events/(?<slug>[^/]+)/?$', dest: '/api/top-teams/__router?__vgc_route=ZXZlbnRzL1tzbHVnXQ&slug=$slug' }`) — o `dest` aponta sempre para o roteador do app (sem o sufixo `.func`), identifica o handler original pelo token base64url do `endpoint.key` em `__vgc_route` e injeta o parâmetro como query, preservando queries extras;
   - caminhos legados (`legacyPaths`): `/frames/(.+)` → `/channel-teams/frames/$1`.
2. **`{ "handle": "filesystem" }`**: serve estáticos e funções no caminho exato.
3. **Depois de `filesystem`**:
   - fallback SPA por site: `^/<slug>(?:/.*)?$` → `/<slug>/index.html` (deep links e refresh);
   - captura final `^/.*$` → `/404.html` com `status: 404` (inclui `/api/*` desconhecido e rotas de sites inexistentes; nunca cai no index de outro app).

### 3.1 Crons

`config.crons` é montado a partir de `site.crons`. O registro limita no Hobby: máximo 2 crons no projeto, cada expressão rodando no máximo 1 vez por dia. Os valores reais:

- `channel-teams`: `{ path: '/api/channel-teams/sync', schedule: '0 6 * * *' }` (o handler `GET /api/channel-teams/sync` valida `Authorization: Bearer CRON_SECRET`);
- `top-teams`: `{ path: '/api/top-teams/sync', schedule: '30 6 * * *' }`.

Se nenhum site tiver crons, a chave `crons` é omitida. Detalhes do Hobby e o limite real de agendamento estão no README.

## 4. Auto-deploy (`scripts/lib/poll.mjs`, `scripts/poll-deploy.mjs`)

- `remoteHead(repo, branch)` executa `git ls-remote <repo> refs/heads/<branch>` (timeout) e devolve o SHA remoto.
- `diffSites(registry, manifest, resolveHead)` compara o commit remoto de cada site `live` com o commit do manifesto publicado (`null` = mudou).
- `pollOnce({ registry, manifest, deployHookUrl, dryRun, ... })`:
  - se nada mudou: retorna `{ changed: false, deployed: false }` sem chamar o hook;
  - se mudou e sem `DEPLOY_HOOK_URL`: erro claro;
  - se mudou e há hook: um `POST` no Deploy Hook (sem corpo), registra o resultado; erro HTTP vira exceção.
- `fetchManifest` trata `404` como "sem manifesto" (tudo mudou), erro de rede/HTTP/JSON com mensagens distintas.
- O workflow `.github/workflows/poll-deploy.yml` roda a cada 30 min e por `workflow_dispatch`, usando `vars.HUB_URL` e `secrets.DEPLOY_HOOK_URL`. O deploy em si é feito pela Vercel (rebuild completo do Hub, que clona os três repos e publica os commits atuais).

Por que polling e não webhooks? Os repositórios originais não têm (e não devem ter) configuração apontando para o Hub; o polling mantém os apps independentes e só dispara deploy quando o HEAD de algum deles muda.

## 5. Emulador local e testes

### 5.1 Emulador (`scripts/lib/emulator.mjs` + `function-runner.mjs`)

Implementa o suficiente da Vercel para testar o output sem deploy:

- lê `config.json` e resolve rotas nas fases pré-`filesystem`, `filesystem` e pós-`filesystem`, incluindo `status`, `headers`, `dest` com `$1` e `$grupo`, `continue`;
- serve `.vercel/output/static` com Content-Type por extensão;
- executa funções `.func/index.mjs` em processo filho com o `env` informado (mais chaves de sistema), montando `req`/`res` no estilo dos helpers Node da Vercel (`req.query`, `req.body`, `req.method`, `req.headers`, `res.status().json()/send()/end()`, etc.);
- rota com `dest` inexistente e sem `continue` encerra em 404 (não cai no fallback SPA);
- usado pelo `npm run preview` e pelos testes de integração.

### 5.2 Servidor Upstash falso (`tests/helpers/fake-upstash.mjs`)

Servidor HTTP local que fala o protocolo REST do Upstash usado por `@upstash/redis` (GET/SET com NX/EX/PX, DEL, PING, pipeline/multi-exec). Cada banco é identificado pelo primeiro segmento da URL (`/my-teams`, `/channel-teams`, `/top-teams`) e tem token próprio; token/banco errado → 401, banco desconhecido → 404. Registra as requisições (`fake.requests`) e expõe os valores por banco (`fake.store(db).values`). Suporta respostas em JSON puro (SDK ≥ 1.41) e base64 quando o cliente pede `Upstash-Encoding: base64`.

### 5.3 Matriz de testes

| Arquivo | O que cobre |
| --- | --- |
| `tests/unit/registry.test.mjs` | registro real (3 sites live, prefixos, crons, externals), normalização e rejeições |
| `tests/unit/codemod.test.mjs` | prefixo de APIs em strings/templates, namespace de storage, idempotência, só frontend |
| `tests/unit/env.test.mjs` | `managedEnvNames`, `computeSiteEnv`, banner (isolamento, share, prefixos, ausência) |
| `tests/unit/endpoints.test.mjs` | descoberta de endpoints (index, estáticos, dinâmicos, auxiliares, erros) |
| `tests/unit/routes.test.mjs` | ordem das rotas, redirects, SPA, 404, crons, captura de parâmetros |
| `tests/unit/assets.test.mjs` | rewrite de assets de `public/`, limites de caminho, binários ignorados |
| `tests/unit/landing.test.mjs` | manifesto e geração da landing/404/assets |
| `tests/unit/poll.test.mjs` | diff de commits, `pollOnce` (dry-run/hook/erros), `fetchManifest`, `remoteHead` |
| `tests/unit/source.test.mjs` | clone git, branch, override local sem lixo, erros |
| `tests/integration/fixture-hub.test.mjs` | Hub completo com 2 apps fixture + 1 `soon`: build, verify, rotas, APIs, env, 404, assets, fallback SPA, falha de verify |
| `tests/integration/real-sites.test.mjs` | output real dos 3 apps: landing, assets, deep links, CRUD/favoritos/seed/health/evento dinâmico, locks de sync, `CRON_SECRET`, isolamento por banco, seed desabilitado sem segredo, auth por app (register/login/logout/me/password), dados por conta e migração legada para `mauricegss` |
| `tests/integration/browser.test.mjs` | navegação real (Chrome/Edge via `playwright-core`): landing → cards → apps (gate de login e fluxo autenticado), renderização, chamadas só nos namespaces corretos, favoritar/desfavoritar via UI, deep link SPA, sem sync automático indevido |
| `tests/workflows/workflows.test.mjs` | workflows de CI e poll-deploy, scripts do package.json, `vercel.json` e presença da documentação |

`tests/integration/*` exige `.vercel/output` (rode `npm run build` antes); no CI (`HUB_REAL_TEST=1`) a ausência é erro. Os testes evitam chamadas de rede aos provedores externos: para validar o caminho autenticado do sync, pré-colocam o lock de sincronização no Redis falso, o que faz o handler responder `409 locked` sem sair para a rede.

## 6. Decisões e riscos técnicos

- **Build Output API v3 em vez de `rewrites` no `vercel.json`**: precisamos de funções em caminhos arbitrários (`api/**` de cada app), crons, rewrites com captura de parâmetros, fallback SPA por site e redirects — tudo com ordem determinística e verificável em `config.json`. O `vercel.json` apenas delega o comando de build e aponta o diretório de saída.
- **Função por endpoint com esbuild**: evita depender do builder de funções da Vercel (que não sabe do namespace `/api/<slug>/`) e permite injetar o banner de ambiente e controlar `maxDuration`/`external`. O custo é que cada função carrega seu próprio bundle (com `@upstash/redis` e código comum), dentro do limite de 250 MB por função.
- **`ffmpeg-static` como `external` no channel-teams**: o binário do ffmpeg não deve ser empacotado no esbuild; é copiado para `node_modules/` dentro do roteador do `channel-teams` (≈83 MB descompactado). Ainda assim, o pipeline de frames do channel-teams **não é funcional na Vercel** (ver abaixo).
- **Codificação de variáveis**: `computeSiteEnv` falha se o mesmo nome estiver em `provide` e `share` do mesmo site; `env.isolate` existe para segredos extras. Nomes canônicos nunca devem ser cadastrados no Hub.
- **Crons no Hobby**: o limite é 2 crons por projeto e 1x/dia por cron; o agendamento pode atrasar até ~59 min. As expressões são fixas (`0 6` e `30 6`) para evitar colisão de horário e ficar dentro do limite. O sync manual (`POST`) continua disponível em ambos os apps.
- **Limitação do `channel-teams` (frames)**: o código original usa `yt-dlp.exe` (binário Windows) e grava imagens em `public/frames` para servir em `/frames/...`. Em funções serverless Linux da Vercel não há binário compatível nem filesystem persistente/gravável servido como estático. O Hub mantém o código original, a rota de sync e o rewrite `/frames/*` → `/channel-teams/frames/*`, mas a geração/entrega de novos frames depende de uma mudança no app original (ex.: armazenar em objeto externo). Os testes não mascaram isso.
- **Limitação do `top-teams`**: o primeiro `GET /api/top-teams/events` grava o seed versionado no Upstash e responde `storage: 'bundled'`; chamadas seguintes leem do banco (`storage: 'upstash'`). O seed tem `syncedAt` antigo e o frontend pode disparar `POST /api/top-teams/sync` quando `stale`; em produção o cron diário e o lock limitam a frequência. Nos testes de navegador o payload é marcado como fresco para não sair à rede.
- **Autenticação (R$ 0 e escopo)**: login por usuário/senha sem e-mail/recuperação de senha (redefinição só manualmente no Upstash), sem rate limit próprio contra força bruta e com sessão de 30 dias revogável no logout. A conta `mauricegss` herda os dados legados; o cookie `vgc_session` vale no domínio inteiro e o SSO efetivo depende de my-teams e channel-teams lerem o mesmo banco Upstash (`vgc_auth_*`), o que acontece no fallback `KV_*` compartilhado. O isolamento entre contas é por chave de usuário, não por banco físico.
- **Dependência de serviços externos**: os builds precisam acessar GitHub e o npm registry (Vercel/CI têm rede). Os syncs precisam de YouTube, Victory Road e Poképastes; indisponibilidade gera erros 500/registrados pelo app original, sem intervenção do Hub.
- **Latência do auto-deploy**: até ~30 min de poll + atraso do agendador do GitHub Actions + build (minutos). Para publicar imediatamente, rode o workflow manualmente ou faça um push direto no repositório do Hub (o CI não faz deploy; a integração Git da Vercel faz).
- **O que ainda pode ser melhorado**: cache de dependências entre builds, `cleanup` de `vendor/` ao final (opcional), teste de contrato dos endpoints originais, e migração do pipeline de frames para storage externo quando o app original permitir.
