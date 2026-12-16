# Adicionando um novo site ao VGC Project Hub

O Hub foi projetado para receber um quarto app independente sem alterar os três atuais: basta registrá-lo em **`hub.config.mjs`**, cadastrar as variáveis prefixadas na Vercel e rodar build/testes. O app continua no repositório dele, com as próprias dependências, banco e visual.

> Regra de ouro: o repositório do Hub não contém código dos apps. Tudo o que o novo app precisa para rodar em `/<slug>/` é resolvido em cópia temporária durante o build (`vendor/<slug>/`, ignorado pelo Git).

## 1. Pré-requisitos do app original

Antes de registrar, confira se o repositório atende ao que o build assume (veja `scripts/build.mjs` e `scripts/lib/*`):

| Requisito | Detalhe |
| --- | --- |
| Repositório público | O clone é `git clone --depth 1 --branch <branch> --single-branch`, sem credenciais. |
| `package.json` + lockfile na raiz | Com `package-lock.json` o build usa `npm ci`; sem ele, `npm install`. |
| Build Vite | `npm run build -- --base=/<slug>/` precisa gerar `<distDir>/index.html` com assets sob `/<slug>/assets/...`. Ajuste `distDir`/`buildArgs`/`buildCommand` no registro se for diferente. |
| APIs em `api/` | Handlers com export default no estilo Vercel (`req`, `res`), `.ts`/`.js`/`.mjs`/`.cjs`; `index` vira a rota da pasta; `[param]` vira rota dinâmica. Arquivos iniciados com `_` são ignorados. |
| APIs chamadas como `/api/...` no frontend | O codemod prefixa strings e template literals para `/api/<slug>/...`; URLs `https://...` não são tocadas. |
| Sem storage local compartilhado | Chaves de `localStorage`/`sessionStorage` são prefixadas para `<slug>:<chave>` automaticamente; se o app usa outro mecanismo de persistência no navegador (IndexedDB, cookies), isole você mesmo no app original. |
| Uma marcação visual própria | O Hub não altera CSS/layout dos apps; cada um mantém o seu design. |

Se o app ainda não está pronto, registre-o com `status: 'soon'`: ele aparece na landing como card "Em breve", sem link e sem build. Para promovê-lo, troque para `status: 'live'` e preencha `repo`.

## 2. Editar `hub.config.mjs`

Tudo é declarado em `sites` (o arquivo é a única fonte de verdade; nada fica espalhado pelos scripts):

```js
{
  slug: 'novo-app',                 // URL /novo-app/ e APIs /api/novo-app/*
  status: 'live',
  title: 'VGC Novo App',
  tagline: 'Frase curta do card.',
  description: 'Descrição exibida na landing.',
  tags: ['React', 'Vite', 'Upstash Redis'],
  accent: '#a78bfa',                // cor do card (não afeta o app)
  icon: 'spark',                    // shield | feed | trophy | spark | bolt | cube
  repo: 'https://github.com/mauricegss/vgc-novo-app',
  branch: 'main',
  env: {
    provide: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    share: [],
    isolate: [],
  },
  api: {
    endpoints: {
      sync: { maxDuration: 300 },   // opcional; padrão 60s
    },
  },
  external: [],
  legacyPaths: [],
  crons: [],
  publicEnv: {},
}
```

Detalhes de cada campo:

- **`slug`**: minúsculas, números e hífens; único; não pode ser reservado (`api`, `_hub`, `_vercel`, `assets`, `index.html`, `404.html`, `hub-manifest.json`, `favicon.ico`, `robots.txt`). O prefixo de ambiente é derivado automaticamente: `novo-app` → `NOVO_APP_`.
- **`icon`**: um dos seis ícones SVG incluídos na landing (`shield`, `feed`, `trophy`, `spark`, `bolt`, `cube`). Se precisar de outro, edite `scripts/lib/landing.mjs` e o teste correspondente.
- **`frontendDirs`** (padrão `['src']`): pastas onde o codemod de API/storage atua. Se o código do app fica em outra pasta, declare-a para o prefixo de `/api/` ser aplicado.
- **`apiDir`** (padrão `api`), **`distDir`** (padrão `dist`), **`install`** (`auto` | `ci` | `install`).
- **`node`** (padrão `nodejs22.x`): runtime das funções; use um runtime aceito pela Vercel.
- **`publicEnv`**: mapa de variáveis de build do Vite, ex.: `{ VITE_API_BASE: 'NOVO_APP_PUBLIC_API_BASE' }`. Só destinos `VITE_*` são aceitos, e apenas valores públicos (eles vão para o bundle do navegador).

Valide o registro antes de qualquer coisa rodando `npm run test:unit` (o teste do registro real valida `hub.config.mjs` e os limites do Hobby).

## 3. Variáveis de ambiente e isolamento

Na Vercel, **todas** as variáveis do projeto chegam a **todas** as funções. Por isso:

1. **Nunca** cadastre no projeto do Hub nomes canônicos como `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `KV_*`, `REDIS_URL`, `DEBUG_FRAMES`, `SEED_SECRET` etc. O banner de ambiente apaga esses nomes antes do código do app rodar.
2. Cadastre somente as variáveis com o prefixo do app:
   - `NOVO_APP_UPSTASH_REDIS_REST_URL` e `NOVO_APP_UPSTASH_REDIS_REST_TOKEN` (banco Upstash **separado** dos outros apps; exceção: apps que usam o `api/_auth.ts` compartilhado de `my-teams`/`channel-teams` precisam ler o mesmo banco `vgc_auth_*` para SSO e contas);
   - qualquer outra variável que o app leia por nome canônico, listada em `env.provide`.
3. O build gera, para **cada função** do site, um banner IIFE antes de qualquer import que:
   - captura `process.env.<PREFIXO>_<NOME>`;
   - apaga todos os nomes gerenciados (`provide` de todos os sites, `share`, `isolate` e os fallbacks `KV_*`/`REDIS_URL`);
   - apaga todas as chaves com o próprio prefixo e com prefixos de outros sites;
   - republica cada nome canônico de `provide` com o valor capturado (ou apaga o nome se a variável não existir);
   - preserva apenas as variáveis de `share` (ex.: `CRON_SECRET`).
4. **`env.share`**: use só para valores realmente compartilhados. Hoje `CRON_SECRET` é compartilhado entre `channel-teams` e `top-teams`, pois os dois validam `Authorization: Bearer ${CRON_SECRET}` nos endpoints de sync/cron. Se o novo app exigir outro segredo comum, adicione-o em `share` e documente no `.env.example` e no README.
5. **`env.isolate`**: nomes canônicos extras que não são `provide` de nenhum site mas que você quer garantir que sejam sempre apagados do ambiente (fallbacks antigos, segredos legados). Os padrões `KV_*`/`REDIS_URL` já são isolados automaticamente (`KV_ISOLATION_DEFAULTS` em `scripts/lib/registry.mjs`).

Atualize `.env.example` com o novo bloco prefixado. Os testes unitários de `env.mjs` verificam o banner isoladamente; os testes de integração verificam no output real que um banco não recebe dados do outro.

> Limitação da Vercel Hobby: não existe variável por função. O isolamento é por convenção de prefixos + banner no bundle. Trate o projeto do Hub como uma fronteira de confiança única: se um app for malicioso, ele pode ler `process.env` **dentro da própria função** (as variáveis prefixadas dos outros apps são apagadas, mas a Vercel entrega o ambiente inteiro ao processo antes do banner).

## 4. Dependências externas (`external`)

Por padrão os handlers são empacotados com **esbuild** (`platform: node`, ESM, `target: node22`, `bundle: true`) em **uma única função roteadora por app** (`functions/api/<slug>/__router.func`), e as dependências npm entram no bundle. Algumas dependências não podem ser empacotadas (binários, assets nativos, requires dinâmicos). Para elas:

```js
external: ['ffmpeg-static'],
```

O build copia a dependência (e suas dependências transitivas) de `node_modules/` para dentro de `functions/api/<slug>/__router.func/node_modules/` **se algum handler do app a importar** — como todos os endpoints do app dividem o roteador, o binário entra uma vez na função do app (ex.: `ffmpeg-static` no `channel-teams`). O `verify` checa o limite de **250 MB descompactados por função** e de **12 funções por deployment** do plano Hobby. Prefira `external` somente quando necessário; empacotar tudo que é JS puro reduz o tamanho.

## 5. Caminhos legados (`legacyPaths`)

O app pode referenciar caminhos absolutos na raiz do domínio (ex.: `/frames/...` no `channel-teams`, que grava imagens em `public/frames`). Para que continuem funcionando sob o Hub, declare um rewrite **antes** do `filesystem`:

```js
legacyPaths: [
  { from: '^/frames/(.+)$', to: '/channel-teams/frames/$1' },
],
```

- `from` é uma regex compatível com PCRE (como nas rotas da Vercel) e deve ser única no projeto — dois sites não podem declarar a mesma.
- `to` deve começar com `/` e pode usar `$1`, `$2`... do regex.
- O destino final precisa existir no output (arquivo estático ou função); um caminho inexistente cai no 404 do Hub (não no index de um app).
- Use `legacyPaths` só para compatibilidade de URLs; para redirecionamentos permanentes prefira um endpoint no próprio app ou uma mudança no app original.

## 6. Crons e limites do plano Hobby

`crons` usa o formato da Vercel (`{ path, schedule }`), com `path` obrigatoriamente dentro de `/api/<slug>/`. Exemplo real do `channel-teams`:

```js
crons: [
  { path: '/api/channel-teams/sync', schedule: '0 6 * * *' },
],
```

O registro aplica os limites do **Vercel Hobby** (R$ 0) e o `verify` os repete no output:

- **No máximo 2 crons por projeto** no total (somando todos os sites). Hoje o Hub já usa os 2 (`channel-teams` às `0 6` e `top-teams` às `30 6`). Um quarto app com cron exigiria remover/consolidar um existente ou migrar para plano pago.
- **No máximo 1 execução por dia por cron**: minuto e hora devem ser valores fixos (`0 6 * * *`, `30 6 * * *`); expressões como `*/15 * * * *` são rejeitadas por `assertHobbyCron`.
- O agendador da Vercel no Hobby pode atrasar até ~59 min; o horário é UTC.
- O endpoint chamado pelo cron deve validar `Authorization: Bearer ${CRON_SECRET}` (e `CRON_SECRET` deve estar em `env.share` do site).
- O sync manual em `POST` continua sendo a forma de atualizar sob demanda.

## 7. Testar localmente

```bash
# 1) opcional: usar um checkout local em vez de clonar (sem .git/node_modules/dist/...)
#    PowerShell:  $env:HUB_SOURCE_NOVO_APP = 'C:/caminho/vgc-novo-app'
#    bash:        export HUB_SOURCE_NOVO_APP=/caminho/vgc-novo-app
#    (a variável é HUB_SOURCE_<SLUG_EM_MAIÚSCULAS_COM_UNDERLINE>)

npm run build      # clona (ou copia o override), compila os 4 apps, gera .vercel/output
npm run verify     # checa rotas, assets, env, limites Hobby e bundles
npm run preview    # http://127.0.0.1:3000 — abra /novo-app/, /api/novo-app/..., /
npm test           # unitários + integração (fixtures, output real, navegador) + workflows
```

Checklist do que o build/verify já confirma para o novo site:

- `/<slug>/` serve o `index.html` do app e `/<slug>` redireciona (`308`) para `/<slug>/`;
- rotas internas/deep link recebem o `index.html` do próprio app e nunca o de outro;
- assets do bundle usam `/<slug>/assets/...` (base do Vite) e arquivos de `public/` são reescritos para `/<slug>/...`;
- nenhum bundle/HTML contém chamada `/api/...` sem o prefixo do site;
- todos os endpoints do app são atendidos por uma única função roteadora `functions/api/<slug>/__router.func` com `.vc-config.json` válido (`nodejs22.x`, `maxDuration` = maior dos endpoints ≤ 300, ≤ 250 MB); o total de funções do projeto fica ≤ 12 (limite Hobby);
- rotas dinâmicas têm grupo nomeado e `dest` apontando para o roteador com `__vgc_route` (token do endpoint) e a query do parâmetro;
- `hub-manifest.json` lista o site com `commit`, `builtAt`, `endpoints`, `crons`, `env` e a landing gera o card.

## 8. Adicionar testes para o novo site

Siga os padrões existentes:

1. **`tests/unit/registry.test.mjs`**: o registro real é carregado e validado; ajuste as expectativas de contagem/lista de slugs e crons.
2. **`tests/integration/real-sites.test.mjs`**: adicione casos para o novo site contra o output real (páginas, deep links, endpoints, erros/validações, banco isolado no Upstash falso). Registre um "banco" em `startFakeUpstash({ databases: { ... } })` com token próprio e inclua as variáveis prefixadas em `storeEnv`, mantendo valores canônicos "envenenados" para provar o isolamento.
3. **`tests/integration/browser.test.mjs`**: se o app tiver UI relevante, adicione um teste de navegação que confirme que ele só chama `/api/<slug>/` e renderiza dados do banco semeado.
4. **`tests/workflows/workflows.test.mjs`**: atualize asserts que dependem da lista de sites, se houver.
5. **`tests/helpers/fixtures.mjs`**: os testes de fixture criam um Hub sintético; não precisam do app novo.

## 9. Publicar

1. Faça commit no repositório do **Hub** (não é necessário alterar os repositórios originais).
2. Na Vercel, cadastre as variáveis prefixadas do novo app em **Settings → Environment Variables** (Production e, se usar, Preview) e remova qualquer nome canônico que tenha sido cadastrado por engano.
3. Faça deploy (push em `main` ou botão **Deploy**). O `verify` roda no fim do build; se algo violar os limites do Hobby o build falha com a mensagem do site/arquivo.
4. O poll de auto-deploy (`poll-deploy.yml`) já acompanha todos os sites `live` do registro: inclua o novo repositório automaticamente, sem mudar o workflow. O `/hub-manifest.json` passa a listar o novo commit e o poll só aciona o Deploy Hook quando o HEAD de algum dos sites muda.
5. Se o novo app tiver cron, confira em Project → Settings → Cron Jobs se ele aparece (limite de 2 no projeto).
6. Valide em produção: `/` (card novo), `/<slug>/`, um deep link, refresh, `GET` de um endpoint e `GET /hub-manifest.json`.

## 10. O que o Hub **não** faz pelo novo app

- Não altera o repositório original nem cria pipeline nele.
- Não compartilha banco, segredo ou storage entre apps (cada um tem seu prefixo/banco; no fallback `KV_*` o banco físico é comum, mas as chaves têm namespace por app). Se o novo app exigir login, implemente a autenticação no repositório original (como em `vgc-my-teams`/`vgc-channel-teams`) e crie os testes de acesso.
- Não converte o app para outro framework, nem injeta funcionalidades: o comportamento é o do código original prefixado.
- Não resolve limitações arquiteturais do app em ambiente serverless (ex.: gravar arquivos em `public/`, usar binário Windows como `yt-dlp.exe`, filesystem persistente). Essas limitações devem ser resolvidas no app original (ex.: storage externo); o Hub apenas preserva rotas/APIs e documenta o risco.
- Não cria um novo projeto Vercel: todos os sites continuam sendo caminhos do mesmo projeto Hub.

Em caso de dúvida, os detalhes de implementação estão em [ARCHITECTURE.md](ARCHITECTURE.md) e o registro real comentado em `hub.config.mjs`.
