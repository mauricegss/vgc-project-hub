# VGC Project Hub

Um único projeto Vercel que publica três aplicações Vite independentes em um só domínio, cada uma no seu caminho:

| Site | URL | Repositório original |
| --- | --- | --- |
| VGC My Teams | `https://<seu-hub>.vercel.app/my-teams/` | [mauricegss/vgc-my-teams](https://github.com/mauricegss/vgc-my-teams) |
| VGC Channel Teams | `https://<seu-hub>.vercel.app/channel-teams/` | [mauricegss/vgc-channel-teams](https://github.com/mauricegss/vgc-channel-teams) |
| VGC Top Teams | `https://<seu-hub>.vercel.app/top-teams/` | [mauricegss/vgc-top-teams](https://github.com/mauricegss/vgc-top-teams) |

O Hub **não copia código dos apps para o repositório**: a cada build ele clona os três repositórios originais, adapta o mínimo necessário em cópias temporárias (`vendor/`, ignorado pelo Git), compila cada um com o seu próprio Vite e publica tudo em `.vercel/output` usando a **Build Output API** da Vercel. Cada app continua com o seu repositório, as suas dependências, o seu visual e os seus dados — o Hub centraliza somente a integração.

O `vgc-my-teams` passa a ser servido pelo Hub; os três repositórios originais continuam existindo e não são alterados. O login e o armazenamento por pessoa foram implementados **dentro dos repositórios originais** (`vgc-my-teams` e `vgc-channel-teams`); o `vgc-top-teams` continua público, sem login.

## Como funciona (visão geral)

```
Usuário ──► https://<hub>.vercel.app/
              ├── /                    landing compacta do Hub (3 cards)
              ├── /_hub/*             CSS/JS/favicon da landing
              ├── /my-teams/*         app 1 (Vite base /my-teams/) — login
              ├── /channel-teams/*    app 2 (Vite base /channel-teams/) — login
              ├── /top-teams/*        app 3 (Vite base /top-teams/) — público
              ├── /api/my-teams/*     funções do app 1 (inclui /api/my-teams/auth/*)
              ├── /api/channel-teams/* funções do app 2 (inclui /api/channel-teams/auth/*)
              ├── /api/top-teams/*    funções do app 3
              ├── /frames/*           caminho legado reescrito p/ /channel-teams/frames/*
              └── /*                  404 do Hub

Build do Hub (Vercel ou local):
  git clone --depth 1 dos 3 repos → vendor/<slug>/
  → codemod no frontend (prefixo /api/<slug>/ + namespace de storage)
  → npm ci/install + build do app com --base=/<slug>/
  → copia dist para static/<slug>/ e ajusta assets de public/
  → empacota todos os handlers de api/ (inclusive api/auth/*) de cada app em uma única função roteadora Vercel + banner de ambiente
  → gera landing, 404, /hub-manifest.json e config.json (rotas + crons)
```

### Rotas e navegação

- `/<slug>` responde `308` para `/<slug>/`.
- `/<slug>/...` é servido pelos arquivos estáticos do app; qualquer rota interna (deep link, refresh) cai no `index.html` daquele app (fallback SPA por site, sem vazar para outro app).
- `/api/<slug>/...` só atende os endpoints daquele app; rota de API desconhecida devolve o 404 do Hub (nunca o `index.html` de outro app).
- `/` e `/_hub/*` são a landing e os assets próprios do Hub.

### Login e dados por pessoa

O `my-teams` e o `channel-teams` exigem login para acessar os dados; o `top-teams` continua público. A implementação vive nos repositórios originais (não no Hub):

- **API** (`api/_auth.ts` + `api/auth/{register,login,logout,me,password}.ts` em cada app): o build descobre as rotas e publica `/api/<slug>/auth/*`. `api/_auth.ts` é auxiliar (prefixo `_`) e não vira endpoint.
- **Senhas**: `scrypt` + sal aleatório por conta; a senha nunca é guardada em texto puro.
- **Sessão**: token aleatório em cookie `vgc_session` com `HttpOnly`, `SameSite=Lax`, `Secure` em produção, `Path=/` (vale nos dois apps do domínio) e validade de 30 dias. Logout apaga a sessão no banco e limpa o cookie; alterar a senha exige a senha atual.
- **Contas e sessões no Redis**: `vgc_auth_user:<usuario>`, `vgc_auth_session:<token>` e o índice `vgc_auth_users` (usado pelo cron do `channel-teams` para sincronizar cada conta com canais).
- **Dados por pessoa**:
  - `my-teams`: `vgc_my_teams:<usuario>:teams` e `vgc_my_teams:<usuario>:copies`;
  - `channel-teams`: `vgc_channel:<usuario>:channels|teams|favorites|meta|seen_videos|sync_lock`;
  - `top-teams`: `vgc-top-teams:v1:*` (público, sem conta).
- **Migração dos dados atuais**: os registros legados (`vgc_teams`, `vgc_copies`, `vgc_new_*`) são copiados de forma **não destrutiva** para a conta `mauricegss` na primeira leitura feita por ela. Contas novas começam vazias. Para herdar os dados atuais, a conta `mauricegss` precisa existir (crie-a antes de divulgar o link; ela é o dono legado).
- **SSO**: o cookie vale no domínio inteiro, mas as contas ficam no Upstash acessado pelo app. No modo padrão (Upstash compartilhado via fallback `KV_*`) `my-teams` e `channel-teams` leem o mesmo banco `vgc_auth_*`, então entrar por um app já autentica no outro — e o cron do `channel-teams` e os dados por pessoa funcionam de forma consistente. Se usar bancos dedicados, `my-teams` e `channel-teams` devem apontar para o **mesmo** banco Upstash; o `top-teams` pode ter outro.
- **Frontend**: `AuthGate` + menu de conta (`AccountButton`, alterar senha/sair) ficam em `src/components/AuthGate.tsx` de cada app; o Hub só prefixa as chamadas `/api/auth/*` no build.

### APIs e isolamento de ambiente

Cada app continua chamando `/api/...` no código original; no build o frontend é reescrito para `/api/<slug>/...` (sem tocar nos repositórios originais). Os endpoints públicos continuam `/api/<slug>/...`, mas todos os handlers de `api/` de um app são atendidos por **uma única função roteadora** em `functions/api/<slug>/__router.func` (3 funções no total, dentro do limite de 12 do Hobby; a rota reescreve para `?__vgc_route=<token>` e o roteador escolhe o handler original):

| App | Prefixo das APIs | Prefixo das variáveis de ambiente |
| --- | --- | --- |
| `my-teams` | `/api/my-teams/*` | `MY_TEAMS_*` |
| `channel-teams` | `/api/channel-teams/*` | `CHANNEL_TEAMS_*` |
| `top-teams` | `/api/top-teams/*` | `TOP_TEAMS_*` |

Como a Vercel entrega todas as variáveis do projeto a todas as funções, o Hub **não usa os nomes canônicos diretamente no projeto**. Em vez disso:

- você cadastra `MY_TEAMS_UPSTASH_REDIS_REST_URL`, `CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL`, `TOP_TEAMS_UPSTASH_REDIS_REST_URL` (e os respectivos tokens, além de `TOP_TEAMS_SEED_SECRET`, `CHANNEL_TEAMS_DEBUG_FRAMES`, etc.);
- cada função recebe um banner gerado no build que apaga os nomes canônicos `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_*`, `SEED_SECRET` etc., remove prefixos de outros apps e publica `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN`/`SEED_SECRET` **somente com os valores do próprio app**;
- `CRON_SECRET` é compartilhado de propósito (`env.share`) para o `Authorization: Bearer ${CRON_SECRET}` dos endpoints de sync/cron.

Os detalhes estão em [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) e o modelo de variáveis em [.env.example](.env.example).

### Upstash Redis: banco compartilhado (R$ 0) ou dedicado

O modelo padrão (e o que está em produção) usa **um único Upstash Free** compartilhado pelos três apps via fallback gerenciado `KV_REST_API_URL`/`KV_REST_API_TOKEN`. Cada app só acessa as suas chaves, que não colidem:

- autenticação (`my-teams` + `channel-teams`): `vgc_auth_user:*`, `vgc_auth_session:*`, `vgc_auth_users`
- `my-teams`: `vgc_my_teams:<usuario>:teams`, `vgc_my_teams:<usuario>:copies` (legado: `vgc_teams`, `vgc_copies`)
- `channel-teams`: `vgc_channel:<usuario>:channels|teams|favorites|meta|seen_videos|sync_lock` (legado: `vgc_new_*`)
- `top-teams`: `vgc-top-teams:v1:*` (payload e lock)

O ideal para isolar fisicamente é ter bancos dedicados: no mínimo **um banco para `my-teams` + `channel-teams`** (eles precisam compartilhar as contas para SSO e para o cron do `channel-teams`; os dados continuam separados por namespace) e, se quiser, outro para `top-teams`. Cadastre URL/token em `MY_TEAMS_UPSTASH_REDIS_REST_*`, `CHANNEL_TEAMS_UPSTASH_REDIS_REST_*` e `TOP_TEAMS_UPSTASH_REDIS_REST_*` — essas variáveis têm prioridade sobre o fallback `KV_*`. Se um banco dedicado for criado pela integração com prefixo, o Hub aceita `MY_TEAMS_KV_REST_API_*`, `CHANNEL_TEAMS_KV_REST_API_*` ou `TOP_TEAMS_KV_REST_API_*` como alias.

As variáveis gerenciadas `KV_*` nunca ficam visíveis para o código dos apps: o banner lê o alias e apaga todos os `KV_*` antes do handler rodar. Os dados nunca se misturam por conta: cada função só enxerga a URL/token do próprio app e cada leitura/escrita usa a chave do usuário autenticado. Em `top-teams`, `TOP_TEAMS_SEED_SECRET` protege `POST /api/top-teams/seed` (header `x-seed-secret`); sem ele a rota fica desativada (`503`).

### Auto-atualização quando um repositório original muda

O Hub tem dois workflows em `.github/workflows/`:

1. **`ci.yml`** — a cada push/PR em `main`: instala dependências do Hub, roda testes unitários, executa o build real dos três apps, `npm run verify` e os testes de integração (emulador + navegador).
2. **`poll-deploy.yml`** — a cada 30 minutos (e manualmente via `workflow_dispatch`): executa `scripts/poll-deploy.mjs`, que compara o HEAD remoto (`git ls-remote`) de cada repositório original com o commit publicado em `/hub-manifest.json` e **só aciona o Vercel Deploy Hook quando algum mudou**. Sem mudança, nenhum deploy é gasto.

Configuração no GitHub (Settings → Secrets and variables → Actions):

- **Variable** `HUB_URL` = `https://<seu-hub>.vercel.app`
- **Secret** `DEPLOY_HOOK_URL` = URL do Deploy Hook do projeto Hub na Vercel (Project Settings → Git → Deploy Hooks)

> O poll evita depender de webhooks dos repositórios originais e não gasta deploys à toa. A latência entre o push no app e o Hub atualizar é de até ~30 min + o tempo de build (o agendamento do GitHub Actions pode atrasar alguns minutos).

## Deploy na Vercel (passo a passo)

Pré-requisitos: conta gratuita na Vercel (plano **Hobby** é suficiente), repositório do Hub no GitHub e três repositórios originais públicos; Upstash Free (um banco compartilhado via fallback `KV_*` ou bancos dedicados prefixados).

1. Crie um repositório no GitHub com este Hub (por exemplo `vgc-project-hub`) e envie o código.
2. Na Vercel, importe **somente o repositório do Hub**. O `vercel.json` já define:
   - `framework: null`
   - `installCommand: npm ci`
   - `buildCommand: npm run build`
   - `outputDirectory: null` (sem override: a Vercel detecta automaticamente o `.vercel/output` da Build Output API)
3. Em **Settings → Environment Variables**, cadastre (Production; opcionalmente Preview/Development) as variáveis do `.env.example`:

   | Variável | Onde obter |
   | --- | --- |
   | `MY_TEAMS_UPSTASH_REDIS_REST_URL` / `MY_TEAMS_UPSTASH_REDIS_REST_TOKEN` | banco Upstash do my-teams → aba REST API |
   | `CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL` / `CHANNEL_TEAMS_UPSTASH_REDIS_REST_TOKEN` | banco Upstash do channel-teams |
   | `CHANNEL_TEAMS_DEBUG_FRAMES` | opcional (`1`/`true` ativa logs do pipeline de frames) |
   | `TOP_TEAMS_UPSTASH_REDIS_REST_URL` / `TOP_TEAMS_UPSTASH_REDIS_REST_TOKEN` | banco Upstash do top-teams |
   | `TOP_TEAMS_SEED_SECRET` | segredo forte de sua escolha para `POST /api/top-teams/seed` |
   | `CRON_SECRET` | segredo forte; a Vercel envia `Authorization: Bearer ${CRON_SECRET}` nos crons |

   **Não cadastre** `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `SEED_SECRET` sem prefixo no projeto do Hub — eles são isolados/apagados pelo banner e não devem ser usados como configuração.
4. Faça o primeiro deploy (push em `main` ou botão **Deploy**). O build clona os três repositórios públicos na Vercel, instala dependências, compila e publica. Acompanhe o log: cada site imprime `pronto (N endpoint(s), commit ...)`.
5. Crie um **Deploy Hook** em Project Settings → Git → Deploy Hooks (branch `main`). Copie a URL.
6. No GitHub do Hub: variable `HUB_URL` e secret `DEPLOY_HOOK_URL` (veja acima). Rode `poll-deploy.yml` manualmente (`workflow_dispatch`) para testar; se nada mudou, ele não aciona deploy.
7. Valide em produção:
   - `/` mostra a landing compacta com os três cards;
   - `/my-teams/` e `/channel-teams/` mostram a tela de login; crie a conta `mauricegss` (dona dos dados legados) e confirme que os 7 times atuais e os dados do `channel-teams` aparecem após o login;
   - `/top-teams/` continua abrindo sem login e `/hub-manifest.json` lista os três sites com commit publicado;
   - `GET /api/top-teams/health` responde `upstashConfigured: true`; `GET /api/top-teams/events` carrega o seed;
   - o cron do `channel-teams` (`0 6 * * *`) e do `top-teams` (`30 6 * * *`) aparece em Project → Settings → Cron Jobs.

## Desenvolvimento local

Requer Node 22+ (o Hub foi testado no Node 26 localmente e no 22 no CI) e Git disponível no PATH.

```bash
npm ci                # dependências do Hub (esbuild + playwright-core)

npm run test:unit     # testes unitários e de workflows (não precisam de build)
npm run build         # clona os 3 repos, compila e gera .vercel/output
npm run verify        # valida rotas, assets, funções, ambiente e limites Hobby
npm run preview       # sobe um emulador local do output em http://127.0.0.1:3000
npm test              # todos os testes: unit + integração (emulador + navegador) + workflows
```

Dicas:

- `HUB_SOURCE_MY_TEAMS=...`, `HUB_SOURCE_CHANNEL_TEAMS=...`, `HUB_SOURCE_TOP_TEAMS=...` usam um checkout local (sem `.git`, `node_modules`, `dist`, `.vercel`, `.frames`, `.local-store.json`) em vez de clonar do GitHub.
- `HUB_BUILD_TIME=2026-01-01T00:00:00.000Z` congela o `generatedAt` do build/manifesto (útil para builds reproduzíveis).
- `tests/integration/real-sites.test.mjs` e `tests/integration/browser.test.mjs` usam o `.vercel/output` já construído e um servidor Upstash falso local; sem output eles são pulados, e com `HUB_REAL_TEST=1` (usado no CI) a ausência do output é erro. O teste de navegador usa Chrome/Edge instalado via `playwright-core`; se não houver navegador, é marcado como skipped.
- `npm run preview` usa o emulador `scripts/lib/emulator.mjs` (rotas do `config.json`, estáticos e funções `.func`). Para dados reais de Redis, aponte as variáveis prefixadas para bancos de teste.

## Limitações e riscos (importante)

### Plano Vercel Hobby (R$ 0)

- **Crons**: no Hobby cada projeto pode ter no máximo **2 crons**, cada um rodando no máximo **1 vez por dia** (o horário pode atrasar até ~59 min). O Hub usa exatamente 2: `channel-teams` às `0 6 * * *` e `top-teams` às `30 6 * * *`. Não é possível rodar de hora em hora no Hobby; para atualizações mais frequentes use o botão de sync manual de cada app (que continua funcionando) ou faça upgrade.
- **Funções serverless**: o Hobby aceita no máximo **12 funções** por deployment. Para caber com folga, o Hub gera **uma função roteadora por app** (3 no total), que despacha para os handlers originais; o `verify` falha se o total passar de 12. O `maxDuration` da função roteadora é o maior entre os endpoints daquele app (o `channel-teams` usa 300s por causa do sync; os outros, 60s).
- **Build**: limite de 45 min por build e 100 deploys/dia no Hobby. O build instala dependências e compila os 3 apps; os três repositórios precisam ser públicos (o clone não usa credenciais).
- **Funções**: até 300 s de duração máxima, 2 GB de memória e 250 MB não comprimidos por função. O Hub já respeita o teto de `maxDuration` (300 s no `sync` do `channel-teams`, 60 s nos demais) e o `verify` valida esses limites e o tamanho do bundle.

### `channel-teams`: pipeline de frames (`yt-dlp`/`ffmpeg`)

O código original extrai prints de vídeos do YouTube gravando arquivos em `public/frames` e referenciando `/frames/...`. Na Vercel:

- funções são *serverless* e somente leitura (exceto `/tmp`); arquivos gravados em `public/frames` **não persistem** entre invocações e não são servidos como estáticos;
- o `yt-dlp.exe` (binário Windows) não existe/roda no runtime Linux da Vercel;
- `ffmpeg-static` é copiado como dependência externa apenas para a função `sync` (para não quebrar o bundle), mas não há filesystem persistente para os frames.

O Hub **preserva o código e o comportamento original** (rotas, APIs, `GET/POST /api/channel-teams/sync`, `legacyPaths` de `/frames/*` → `/channel-teams/frames/*`), mas a parte de geração/armazenamento local de frames não é funcional na Vercel. O feed de times com PokéPaste, canais, favoritos, sync e respostas JSON continuam funcionando; vídeos que dependem apenas dos prints ficam limitados até que o app original adote armazenamento externo (ex.: objeto externo/Upstash) ou seja executado em ambiente com filesystem. Isso é uma limitação real da arquitetura serverless, não um bug de roteamento do Hub.

### Outros pontos

- **Login/contas (limitações)**: não há e-mail, verificação de conta nem recuperação de senha — se esquecer a senha, só é possível redefinir removendo/reescrevendo a chave `vgc_auth_user:<usuario>` no Upstash. Não há rate limit próprio contra força bruta (a Vercel/Upstash podem limitar por conta); use senhas fortes e únicas. A conta `mauricegss` herda os dados legados na primeira leitura; crie-a com senha forte antes de divulgar o endereço. A sessão dura 30 dias e é revogada no logout. O `top-teams` não tem login por design.
- **Banco compartilhado**: no Upstash Free, `my-teams` e `channel-teams` precisam compartilhar o mesmo banco para SSO e para o cron do `channel-teams` enxergar as contas; se um dia forem separados, replique as contas ou aponte os dois para o mesmo banco. Os limites do Upstash Free (comandos/mês e armazenamento) valem para o conjunto.
- **Auto-deploy**: depende do GitHub Actions agendado (pode atrasar) e do Deploy Hook. O poll lê `/hub-manifest.json` publicado; se o Hub estiver fora do ar ou o manifesto não existir, o script falha com erro claro no log do workflow. O Vercel Deploy Hook é um segredo; não o exponha no frontend.
- **Isolamento de ambiente**: é feito pelo prefixo + banner de build. Se alguém cadastrar um nome canônico sem prefixo no projeto, ele não será usado pelas funções (o banner apaga), mas para evitar confusão siga a tabela; nunca coloque segredos em variáveis `VITE_*` (elas vão para o bundle do navegador).
- **Ambiente compartilhado entre funções**: o banner roda antes dos imports de cada função e remove variáveis de outros apps; os testes de integração verificam que cada API só acessa o banco do próprio app e que segredos antigos não vazam.
- **Syncs externos**: os endpoints de sync acessam fontes externas (YouTube, Victory Road, Poképastes) e dependem delas; os testes automáticos exercitam os caminhos de autenticação/lock/validação sem chamar a rede externa.
- **Repositórios originais**: precisam permanecer públicos e com `package.json`/lockfile na raiz. O Hub não altera os originais; qualquer ajuste é feito em cópia temporária no build.

## Estrutura do repositório

```
hub.config.mjs            registro dos sites (único lugar para adicionar/editar sites)
vercel.json               configuração do projeto Vercel (Build Output API via npm run build)
package.json              scripts build/verify/preview/poll-deploy/test
hub/                      templates da landing do Hub, 404 e assets (/_hub/)
scripts/
  build.mjs               pipeline de build dos sites e geração do output
  verify-output.mjs       validação do output
  serve-output.mjs        preview local (emulador)
  poll-deploy.mjs         verificação de commits + Deploy Hook
  lib/                    registro, source (clone), codemod, env, endpoints, functions,
                          routes, assets, landing, verify, emulator, poll, fs
tests/
  unit/                   testes unitários das bibliotecas e do registro real
  integration/            fixture Hub, sites reais (emulador + Upstash falso) e navegador
  workflows/              validação dos workflows, scripts e documentação
  helpers/                fixtures e servidor Upstash REST falso
.github/workflows/        ci.yml e poll-deploy.yml
docs/                     ARCHITECTURE.md e ADDING-A-SITE.md
.env.example              referência das variáveis de ambiente
```

Documentação detalhada: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/ADDING-A-SITE.md](docs/ADDING-A-SITE.md).
