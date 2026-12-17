/**
 * VGC Project Hub — registro de sites.
 *
 * Este é o ÚNICO lugar que precisa ser editado para adicionar um novo site.
 * Cada site continua sendo um repositório independente: o Hub só o busca no
 * momento do build, adapta o necessário (base do Vite + prefixo das APIs +
 * namespace de localStorage) em uma cópia temporária e publica o resultado
 * em `/<slug>/`.
 *
 * Campos de um site "live":
 *   slug         segmento da URL e namespace das APIs (ex.: "my-teams")
 *   repo         URL do repositório GitHub (ou "owner/name")
 *   branch       branch acompanhada (padrão: "main")
 *   title        nome exibido no card do Hub
 *   tagline      frase curta exibida no card
 *   description  texto do card
 *   tags         tecnologias exibidas no card
 *   icon         "shield" | "feed" | "trophy" | "spark" | "bolt" | "cube"
 *   accent       cor de destaque do card no Hub (não afeta o site original)
 *   env.provide  variáveis (nomes canônicos usados pelo código original) que o
 *                Hub entrega a partir de `<PREFIXO>_<NOME>` (ex.:
 *                MY_TEAMS_UPSTASH_REDIS_REST_URL)
 *   env.share    variáveis compartilhadas entre apps (ex.: CRON_SECRET)
 *   env.isolate  nomes extras que devem ser apagados do ambiente da função
 *                (os provides de todos os sites e os fallbacks KV_* já são
 *                isolados automaticamente)
 *   api          ajustes por endpoint (ex.: { endpoints: { sync: { maxDuration: 300 } } })
 *   external     dependências que não podem ser empacotadas no bundle da função
 *                (ex.: binários como ffmpeg-static) e são copiadas para dentro
 *                apenas das funções que as importam
 *   crons        agendamentos Vercel (no plano Hobby: no máximo 1x por dia e
 *                no máximo 2 crons por projeto)
 *   legacyPaths  caminhos absolutos na raiz do domínio que o app ainda referencia
 *   publicEnv    mapa de variáveis públicas de build (opcional)
 *   env.aliases  mapa <NOME_CANONICO> -> [nomes alternativos] para variáveis
 *                gerenciadas por integrações (ex.: Upstash Marketplace injeta
 *                KV_REST_API_URL/TOKEN). Aliases são tentados depois de
 *                <PREFIXO>_<NOME> e apagados do ambiente pelo banner.
 */
export default {
  hub: {
    name: 'VGC Project Hub',
    tagline: 'Central de ferramentas competitivas de Pokémon VGC',
    description:
      'Monte seus times, acompanhe os criadores que você segue e estude o Top 8 dos maiores torneios — tudo em um só lugar, com cada ferramenta mantendo sua própria independência.',
    version: '1.0.0',
  },

  defaults: {
    branch: 'main',
    node: 'nodejs22.x',
    maxDuration: 60,
    maxDurationCap: 300, // limite do plano Vercel Hobby
    frontendDirs: ['src'],
    distDir: 'dist',
    apiDir: 'api',
    install: 'auto', // "ci" quando existe package-lock.json, senão "install"
    buildArgs: ['--base={base}'],
  },

  sites: [
    {
      slug: 'my-teams',
      status: 'live',
      title: 'VGC My Teams',
      tagline: 'Seus times, sem conflitos de Pokémon.',
      description:
        'Organize seus times competitivos, monte combos e descubra quais Pokémon precisam de cópias extras no jogo.',
      repo: 'https://github.com/mauricegss/vgc-my-teams',
      branch: 'main',
      tags: ['React', 'Vite', 'TypeScript', 'Tailwind CSS', 'Upstash Redis'],
      accent: '#6b8cff',
      icon: 'shield',
      env: {
        provide: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
        share: [],
        // Upstash via Vercel Marketplace: o banco conectado sem prefixo expõe
        // KV_REST_API_URL/TOKEN gerenciados e sensíveis. Se um dia houver banco
        // dedicado com prefixo, MY_TEAMS_UPSTASH_REDIS_REST_* tem prioridade.
        aliases: {
          UPSTASH_REDIS_REST_URL: ['MY_TEAMS_KV_REST_API_URL', 'KV_REST_API_URL'],
          UPSTASH_REDIS_REST_TOKEN: ['MY_TEAMS_KV_REST_API_TOKEN', 'KV_REST_API_TOKEN'],
        },
      },
    },
    {
      slug: 'channel-teams',
      status: 'live',
      title: 'VGC Channel Teams',
      tagline: 'Times novos dos criadores que você acompanha.',
      description:
        'Feed de times extraídos automaticamente de vídeos do YouTube, com favoritos, canais configuráveis e sincronização agendada.',
      repo: 'https://github.com/mauricegss/vgc-channel-teams',
      branch: 'main',
      tags: ['React', 'Vite', 'TypeScript', 'Tailwind CSS', 'Upstash Redis', 'Cron'],
      accent: '#2dd4bf',
      icon: 'feed',
      env: {
        provide: [
          'UPSTASH_REDIS_REST_URL',
          'UPSTASH_REDIS_REST_TOKEN',
          'DEBUG_FRAMES',
        ],
        share: ['CRON_SECRET'],
        // Enquanto só existir o Upstash Free do time, os três apps usam o mesmo
        // banco com namespaces de chave distintos (vgc_new_*). Para isolar em
        // outro banco, defina CHANNEL_TEAMS_UPSTASH_REDIS_REST_URL/TOKEN (ou
        // conecte um recurso com prefixo CHANNEL_TEAMS_).
        aliases: {
          UPSTASH_REDIS_REST_URL: ['CHANNEL_TEAMS_KV_REST_API_URL', 'KV_REST_API_URL'],
          UPSTASH_REDIS_REST_TOKEN: ['CHANNEL_TEAMS_KV_REST_API_TOKEN', 'KV_REST_API_TOKEN'],
        },
      },
      api: {
        endpoints: {
          sync: { maxDuration: 300 },
        },
      },
      external: ['ffmpeg-static'],
      legacyPaths: [
        // Prints antigos: `/frames/<arquivo>` agora é servido pela função do app
        // (`/api/channel-teams/frames/:name`); o destino aponta direto para o
        // roteador para não depender de encadear rewrites na Vercel.
        // `ZnJhbWVzL1tuYW1lXQ` = base64url de "frames/[name]".
        {
          from: '^/frames/([^/]+)$',
          to: '/api/channel-teams/__router?__vgc_route=ZnJhbWVzL1tuYW1lXQ&name=$1',
        },
      ],
      crons: [
        // Hobby: no máximo 1 execução por dia (o Cron do Vercel pode atrasar até ~59 min).
        { path: '/api/channel-teams/sync', schedule: '0 6 * * *' },
      ],
    },
    {
      slug: 'top-teams',
      status: 'live',
      title: 'VGC Top Teams',
      tagline: 'O Top 8 dos maiores torneios, decifrado.',
      description:
        'Composição completa, spreads de stat points quando publicados e a fonte de cada lista do Top 8 dos maiores eventos de Pokémon VGC.',
      repo: 'https://github.com/mauricegss/vgc-top-teams',
      branch: 'main',
      tags: ['React', 'Vite', 'TypeScript', 'Tailwind CSS', 'Upstash Redis', 'Cron'],
      accent: '#f59e0b',
      icon: 'trophy',
      env: {
        provide: [
          'UPSTASH_REDIS_REST_URL',
          'UPSTASH_REDIS_REST_TOKEN',
          'SEED_SECRET',
        ],
        share: ['CRON_SECRET'],
        // Mesmo fallback do channel-teams; TOP_TEAMS_UPSTASH_REDIS_REST_* tem
        // prioridade se um banco dedicado for configurado depois.
        aliases: {
          UPSTASH_REDIS_REST_URL: ['TOP_TEAMS_KV_REST_API_URL', 'KV_REST_API_URL'],
          UPSTASH_REDIS_REST_TOKEN: ['TOP_TEAMS_KV_REST_API_TOKEN', 'KV_REST_API_TOKEN'],
        },
      },
      crons: [
        // Hobby: no máximo 2 crons por projeto e no máximo 1x por dia em cada.
        { path: '/api/top-teams/sync', schedule: '30 6 * * *' },
      ],
    },
  ],
};
