/**
 * Servidor Upstash Redis REST falso para os testes de integração.
 *
 * Cada app recebe uma URL base diferente (ex.: http://127.0.0.1:PORT/my-teams)
 * e um token diferente. O estado é separado por segmento da URL, então se o
 * Hub deixasse um app enxergar o banco de outro (URL/token trocados ou vazados)
 * os testes detectariam imediatamente respostas de outro conjunto de dados.
 *
 * Suporta o subconjunto usado pelos apps: GET, SET (NX/EX/PX), DEL, PING,
 * pipeline e multi-exec, no protocolo REST do Upstash.
 */
import { createServer } from 'node:http';

function parseCommand(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Comando inválido.');
  const [name, ...args] = raw.map((item) => String(item));
  return { name: name.toUpperCase(), args };
}

// O SDK @upstash/redis pede `Upstash-Encoding: base64` por padrão e decodifica
// strings (inclusive dentro de arrays) como base64. "OK" é a única exceção.
function encodeResult(value) {
  if (value === 'OK') return 'OK';
  if (typeof value === 'string') return Buffer.from(value, 'utf8').toString('base64');
  if (Array.isArray(value)) return value.map(encodeResult);
  return value;
}

function createStore() {
  const values = new Map(); // key -> { value, expiresAt? }
  const alive = (entry) => entry && (!entry.expiresAt || entry.expiresAt > Date.now());
  return {
    values,
    execute(cmd) {
      const { name, args } = parseCommand(cmd);
      switch (name) {
        case 'GET': {
          const entry = values.get(args[0]);
          if (!alive(entry)) {
            if (entry) values.delete(args[0]);
            return null;
          }
          return entry.value;
        }
        case 'SET': {
          const [key, value, ...options] = args;
          let nx = false;
          let px = null;
          let ex = null;
          for (let i = 0; i < options.length; i += 1) {
            const opt = options[i].toUpperCase();
            if (opt === 'NX') nx = true;
            else if (opt === 'EX') {
              ex = Number(options[++i]);
            } else if (opt === 'PX') {
              px = Number(options[++i]);
            } else if (opt === 'XX') {
              // não usado pelos apps; ignora
            }
          }
          const existing = values.get(key);
          if (nx && alive(existing)) return null;

          const entry = { value };
          if (Number.isFinite(px) && px > 0) entry.expiresAt = Date.now() + px;
          else if (Number.isFinite(ex) && ex > 0) entry.expiresAt = Date.now() + ex * 1000;
          values.set(key, entry);
          return 'OK';
        }
        case 'DEL': {
          let removed = 0;
          for (const key of args) {
            if (values.delete(key)) removed += 1;
          }
          return removed;
        }
        case 'PING':
          return 'PONG';
        case 'SETEX': {
          const [key, seconds, value] = args;
          values.set(key, { value, expiresAt: Date.now() + Number(seconds) * 1000 });
          return 'OK';
        }
        case 'TTL': {
          const entry = values.get(args[0]);
          if (!alive(entry)) return -2;
          if (!entry.expiresAt) return -1;
          return Math.ceil((entry.expiresAt - Date.now()) / 1000);
        }
        default:
          throw new Error(`Comando não suportado pelo fake Upstash: ${name}`);
      }
    },
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startFakeUpstash({ databases, port = 0, host = '127.0.0.1' } = {}) {
  // databases: { [dbName]: { token } }
  const stores = new Map();
  const tokens = new Map();
  for (const [name, cfg] of Object.entries(databases ?? {})) {
    stores.set(name, createStore());
    tokens.set(cfg.token, name);
  }

  const requests = [];

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const body = await readBody(req);
      const auth = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const segments = url.pathname.split('/').filter(Boolean);
      const dbName = segments[0] ?? '';
      const action = segments[1] ?? '';
      requests.push({ method: req.method, path: url.pathname, db: dbName, action });

      // Versões antigas do SDK pedem `Upstash-Encoding: base64` e decodificam
      // strings; as novas (>=1.41) usam JSON puro por padrão.
      const wantsBase64 =
        String(req.headers['upstash-encoding'] ?? '').toLowerCase() === 'base64';
      const encode = (value) => (wantsBase64 ? encodeResult(value) : value);

      const send = (status, payload) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          ...(wantsBase64 ? { 'upstash-encoding': 'base64' } : {}),
        });
        res.end(JSON.stringify(payload));
      };

      if (!stores.has(dbName)) return send(404, { error: 'database desconhecido' });
      if (tokens.get(auth) !== dbName) return send(401, { error: 'token inválido para este banco' });

      const store = stores.get(dbName);
      const payload = body ? JSON.parse(body) : null;

      if (action === 'pipeline' || action === 'multi-exec') {
        if (!Array.isArray(payload)) return send(400, { error: 'pipeline inválido' });
        const results = payload.map((entry) => {
          try {
            const cmd = Array.isArray(entry) ? entry : entry?.args ?? entry;
            return { result: encode(store.execute(cmd)) };
          } catch (error) {
            return { error: error.message };
          }
        });
        return send(200, results);
      }

      if (Array.isArray(payload)) {
        try {
          return send(200, { result: encode(store.execute(payload)) });
        } catch (error) {
          return send(400, { error: error.message });
        }
      }

      return send(400, { error: 'corpo inválido' });
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error?.message ?? String(error) }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    port: actualPort,
    urlFor(dbName) {
      return `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/${dbName}`;
    },
    tokenFor(dbName) {
      return databases[dbName]?.token;
    },
    store(dbName) {
      return stores.get(dbName);
    },
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
