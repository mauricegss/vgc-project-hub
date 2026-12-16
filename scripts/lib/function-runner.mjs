/**
 * Processo filho que executa uma única invocação de função, imitando o
 * runtime Node da Vercel com `shouldAddHelpers: true` (req.query, req.body,
 * res.status().json(), etc.). Cada chamada nasce em um processo limpo, então
 * o banner de ambiente da função roda do zero — exatamente como em produção.
 */
import { pathToFileURL } from 'node:url';

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    out[key] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function parseBody(headers, bodyBase64) {
  if (!bodyBase64) return undefined;
  const raw = Buffer.from(bodyBase64, 'base64');
  if (raw.length === 0) return undefined;
  const text = raw.toString('utf8');
  const contentType = String(headers['content-type'] ?? '');
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const out = {};
    for (const [key, value] of new URLSearchParams(text)) {
      if (key in out) out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
      else out[key] = value;
    }
    return out;
  }
  return text;
}

async function handleRequest(msg) {
  const headers = {};
  for (const [key, value] of Object.entries(msg.headers ?? {})) {
    headers[key.toLowerCase()] = value;
  }
  const req = {
    method: msg.method ?? 'GET',
    url: msg.url ?? '/',
    headers,
    query: msg.query ?? {},
    cookies: parseCookies(headers.cookie),
    body: parseBody(headers, msg.bodyBase64),
    socket: { remoteAddress: '127.0.0.1' },
  };

  const state = {
    statusCode: 200,
    headers: {},
    chunks: [],
    ended: false,
  };
  let sendResponse;

  const serialized = () => {
    const rawBody = Buffer.concat(state.chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c)))));
    return {
      statusCode: state.statusCode,
      headers: state.headers,
      bodyBase64: rawBody.toString('base64'),
    };
  };

  const finish = () => {
    if (state.ended) return;
    state.ended = true;
    sendResponse(serialized());
  };

  const res = {
    status(code) {
      state.statusCode = code;
      return res;
    },
    setHeader(name, value) {
      state.headers[String(name).toLowerCase()] = value;
      return res;
    },
    getHeader(name) {
      return state.headers[String(name).toLowerCase()];
    },
    removeHeader(name) {
      delete state.headers[String(name).toLowerCase()];
    },
    writeHead(code, headerOrMessage, maybeHeaders) {
      state.statusCode = code;
      const extra = typeof headerOrMessage === 'object' && headerOrMessage !== null ? headerOrMessage : maybeHeaders;
      for (const [key, value] of Object.entries(extra ?? {})) {
        state.headers[String(key).toLowerCase()] = value;
      }
      return res;
    },
    write(chunk, encoding) {
      if (state.ended) return false;
      if (Buffer.isBuffer(chunk)) state.chunks.push(chunk);
      else if (typeof chunk === 'string') state.chunks.push(Buffer.from(chunk, encoding || 'utf8'));
      else state.chunks.push(Buffer.from(String(chunk)));
      return true;
    },
    end(chunk, encoding) {
      if (state.ended) return res;
      if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
      finish();
      return res;
    },
    json(body) {
      if (!state.headers['content-type']) state.headers['content-type'] = 'application/json; charset=utf-8';
      state.chunks.push(Buffer.from(JSON.stringify(body)));
      finish();
      return res;
    },
    send(body) {
      if (state.ended) return res;
      if (body === undefined || body === null) return this.end();
      if (Buffer.isBuffer(body)) {
        if (!state.headers['content-type']) state.headers['content-type'] = 'application/octet-stream';
        state.chunks.push(body);
        finish();
        return res;
      }
      if (typeof body === 'object') return this.json(body);
      if (!state.headers['content-type']) state.headers['content-type'] = 'text/html; charset=utf-8';
      state.chunks.push(Buffer.from(String(body)));
      finish();
      return res;
    },
    sendStatus(code) {
      state.statusCode = code;
      state.chunks.push(Buffer.from(String(code)));
      finish();
      return res;
    },
    redirect(codeOrUrl, maybeUrl) {
      let code = 302;
      let url = codeOrUrl;
      if (typeof codeOrUrl === 'number') {
        code = codeOrUrl;
        url = maybeUrl;
      }
      state.statusCode = code;
      state.headers.location = url;
      finish();
      return res;
    },
  };

  return new Promise((resolve, reject) => {
    sendResponse = (response) => {
      if (state.ended) resolve(response);
    };
    (async () => {
      try {
        const mod = await import(pathToFileURL(process.argv[2]).href);
        const handler = mod.default ?? mod.handler;
        if (typeof handler !== 'function') {
          throw new Error('Handler padrão não encontrado no bundle da função.');
        }
        await handler(req, res);
        if (!state.ended) {
          // Alguns handlers retornam uma Promise sem chamar res.end; considera erro.
          throw new Error('O handler terminou sem enviar resposta (nem res.json/res.end).');
        }
      } catch (error) {
        if (!state.ended) {
          state.statusCode = 500;
          state.headers['content-type'] = 'application/json; charset=utf-8';
          state.chunks = [
            Buffer.from(
              JSON.stringify({
                error: error instanceof Error ? error.message : 'Erro interno na função.',
              }),
            ),
          ];
          state.ended = true;
          resolve(serialized());
        }
      }
    })();
  });
}

process.on('message', async (msg) => {
  if (!msg || msg.type !== 'request') return;
  if (process.__hubHandled) return;
  process.__hubHandled = true;
  const response = await handleRequest(msg);
  process.send({ type: 'response', response }, () => {
    process.exit(0);
  });
});

process.on('uncaughtException', (error) => {
  try {
    process.send(
      {
        type: 'response',
        response: {
          statusCode: 500,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          bodyBase64: Buffer.from(JSON.stringify({ error: error?.message ?? 'Erro inesperado.' })).toString('base64'),
        },
      },
      () => process.exit(1),
    );
  } catch {
    process.exit(1);
  }
});

process.on('unhandledRejection', (error) => {
  process.on('uncaughtException', () => {});
  process.emit('uncaughtException', error instanceof Error ? error : new Error(String(error)));
});

process.send({ type: 'ready' });
