/**
 * Emulador local do output da Vercel (Build Output API):
 *  - resolve `config.json` (rotas antes/depois de `handle: filesystem`);
 *  - serve `.vercel/output/static` com os Content-Types básicos;
 *  - executa funções `.func` em processo filho, com o ambiente informado,
 *    imitando os helpers Node (`req.query`, `req.body`, `res.status().json()`).
 */
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJson } from './fs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'function-runner.mjs');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

const SYSTEM_ENV_KEYS = [
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'SystemDrive',
  'ComSpec',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
];

function withSystemEnv(env) {
  const out = {};
  for (const key of SYSTEM_ENV_KEYS) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  return { ...out, ...env };
}

function contentTypeFor(file) {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function addQueryValue(query, key, value) {
  if (!(key in query)) query[key] = value;
  else if (Array.isArray(query[key])) query[key].push(value);
  else query[key] = [query[key], value];
}

function parseQueryObject(searchParams) {
  const query = {};
  for (const [key, value] of searchParams) addQueryValue(query, key, value);
  return query;
}

function expandDest(dest, match) {
  const groups = match.groups ?? {};
  return dest.replace(/\$([A-Za-z_][A-Za-z0-9_]*|\d+)/g, (whole, token) => {
    if (/^\d+$/.test(token)) return match[Number(token)] ?? '';
    return Object.prototype.hasOwnProperty.call(groups, token) ? String(groups[token]) : whole;
  });
}

function isPathInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function startEmulator({
  outputDir,
  env,
  port = 0,
  host = '127.0.0.1',
  workDir,
  log = () => {},
  functionTimeoutMs,
} = {}) {
  const output = path.resolve(outputDir ?? '.vercel/output');
  const staticDir = path.join(output, 'static');
  const functionsDir = path.join(output, 'functions');
  const config = await readJson(path.join(output, 'config.json'));
  if (!config || config.version !== 3 || !Array.isArray(config.routes)) {
    throw new Error('[emulador] config.json inválido ou ausente em ' + output);
  }

  const routes = config.routes.map((route) => ({
    ...route,
    re: route.src ? new RegExp(route.src) : null,
  }));
  const fsIndex = routes.findIndex((route) => route.handle === 'filesystem');
  const preRoutes = fsIndex === -1 ? routes : routes.slice(0, fsIndex);
  const postRoutes = fsIndex === -1 ? [] : routes.slice(fsIndex + 1);

  const baseEnv = env ? withSystemEnv(env) : { ...process.env };
  const functionCwd = workDir ?? path.join(os.tmpdir(), 'vgc-hub-emulator-cwd');
  mkdirSync(functionCwd, { recursive: true });

  function resolveStatic(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const segments = decoded.split('/').filter(Boolean);
    if (segments.some((seg) => seg === '..' || seg === '.')) return null;
    let target = path.join(staticDir, ...segments);
    if (!isPathInside(staticDir, target)) return null;
    try {
      const info = statSync(target);
      if (info.isDirectory()) target = path.join(target, 'index.html');
    } catch {
      return null;
    }
    try {
      if (statSync(target).isFile()) return target;
    } catch {
      return null;
    }
    return null;
  }

  function resolveFunction(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const rel = decoded.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!rel) return null;
    const segments = rel.split('/');
    if (segments.some((seg) => seg === '..' || seg === '.')) return null;
    const funcDir = path.join(functionsDir, ...segments) + '.func';
    if (!isPathInside(functionsDir, funcDir)) return null;
    if (!existsSync(funcDir) || !statSync(funcDir).isDirectory()) return null;
    try {
      const vc = JSON.parse(readFileSync(path.join(funcDir, '.vc-config.json'), 'utf8'));
      const entry = path.join(funcDir, vc.handler || 'index.mjs');
      if (!existsSync(entry)) return null;
      return { funcDir, entry, vc };
    } catch {
      return null;
    }
  }

  async function invokeFunction(fn, ctx) {
    const bodyBase64 = ctx.bodyBuffer?.length ? ctx.bodyBuffer.toString('base64') : '';
    const request = {
      method: ctx.method,
      url: ctx.url,
      headers: ctx.headers,
      query: ctx.query,
      bodyBase64,
    };
    const timeoutMs = functionTimeoutMs ?? Math.min(300, Number(fn.vc.maxDuration) || 60) * 1000 + 5000;

    return new Promise((resolve) => {
      const child = fork(RUNNER, [fn.entry], {
        cwd: functionCwd,
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      let ready = false;

      const finish = (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (child.connected) child.disconnect();
        } catch {
          // ignora
        }
        try {
          child.kill();
        } catch {
          // ignora
        }
        if (stdout && log) log(stdout.trimEnd());
        if (stderr && log) log(stderr.trimEnd());
        resolve(response);
      };

      const timer = setTimeout(() => {
        finish({
          statusCode: 504,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: Buffer.from(JSON.stringify({ error: 'Tempo limite da função excedido.' })),
        });
      }, timeoutMs);

      child.stdout?.on('data', (chunk) => {
        const text = chunk.toString();
        stdout += text;
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          ready = true;
          child.send({ type: 'request', ...request });
          return;
        }
        if (msg.type === 'response') {
          const r = msg.response ?? {};
          finish({
            statusCode: r.statusCode ?? 200,
            headers: r.headers ?? {},
            body: Buffer.from(r.bodyBase64 ?? '', 'base64'),
          });
        }
      });

      child.on('error', (error) => {
        finish({
          statusCode: 500,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: Buffer.from(
            JSON.stringify({ error: `Falha ao executar função: ${error.message}` }),
          ),
        });
      });

      child.on('exit', (code, signal) => {
        if (!settled) {
          finish({
            statusCode: 500,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: Buffer.from(
              JSON.stringify({
                error: `Função finalizou sem resposta (code=${code}, signal=${signal}).`,
                stderr: stderr.slice(0, 2000),
              }),
            ),
          });
        }
      });
      // Evita variável não usada em alguns caminhos.
      void ready;
    });
  }

  function serveStatic(file, statusCode, extraHeaders = {}) {
    return {
      statusCode: statusCode ?? 200,
      headers: {
        'content-type': contentTypeFor(file),
        ...extraHeaders,
      },
      file,
    };
  }

  function matchRoute(route, currentPath, method) {
    if (!route.src) return null;
    if (Array.isArray(route.methods) && !route.methods.includes(method)) return null;
    const match = route.re.exec(currentPath);
    if (!match) return null;
    if (match.index !== 0) return null;
    return match;
  }

  async function tryFilesystem(ctx, statusOverride) {
    const staticFile = resolveStatic(ctx.currentPath);
    if (staticFile) return serveStatic(staticFile, statusOverride);
    const fn = resolveFunction(ctx.currentPath);
    if (fn) {
      const response = await invokeFunction(fn, ctx);
      return {
        statusCode: response.statusCode,
        headers: response.headers,
        body: response.body,
      };
    }
    return null;
  }

  async function processRoutes(routeList, ctx, statusOverride) {
    for (const route of routeList) {
      if (route.handle) continue;
      const match = matchRoute(route, ctx.currentPath, ctx.method);
      if (!match) continue;

      if (route.headers && !route.continue) {
        ctx.pendingHeaders = { ...(ctx.pendingHeaders ?? {}), ...route.headers };
      }
      if (route.status && !route.dest) {
        return {
          statusCode: route.status,
          headers: { ...(route.headers ?? {}) },
          body: Buffer.alloc(0),
        };
      }
      if (route.dest) {
        const expanded = expandDest(route.dest, match);
        const qIndex = expanded.indexOf('?');
        const destPath = qIndex === -1 ? expanded : expanded.slice(0, qIndex);
        const destQuery = qIndex === -1 ? '' : expanded.slice(qIndex + 1);
        ctx.currentPath = destPath;
        if (destQuery) {
          for (const [key, value] of new URLSearchParams(destQuery)) addQueryValue(ctx.query, key, value);
        }
        const nextStatus = route.status ?? statusOverride;
        const found = await tryFilesystem(ctx, nextStatus);
        if (found) {
          if (ctx.pendingHeaders) found.headers = { ...ctx.pendingHeaders, ...found.headers };
          return found;
        }
        // Sem `continue`, um `dest` que não existe encerra a rota com 404
        // (não cai no fallback SPA de outro site nem em rotas posteriores).
        if (route.continue) continue;
        const fallback404 = resolveStatic('/404.html');
        return fallback404
          ? serveStatic(fallback404, 404)
          : {
              statusCode: 404,
              headers: { 'content-type': 'text/plain; charset=utf-8' },
              body: Buffer.from('Not Found'),
            };
      }
      if (route.headers && !route.dest) {
        return {
          statusCode: route.status ?? 200,
          headers: { ...(route.headers ?? {}) },
          body: Buffer.alloc(0),
        };
      }
    }
    return null;
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) headers[key.toLowerCase()] = value;

    const ctx = {
      method,
      url: req.url ?? '/',
      headers,
      bodyBuffer: Buffer.concat(chunks),
      query: parseQueryObject(url.searchParams),
      currentPath: url.pathname,
      pendingHeaders: null,
    };

    let result = await processRoutes(preRoutes, ctx, null);
    if (!result) result = await tryFilesystem(ctx, null);
    if (!result) result = await processRoutes(postRoutes, ctx, null);
    if (!result) {
      const fallback404 = resolveStatic('/404.html');
      result = fallback404
        ? serveStatic(fallback404, 404)
        : {
            statusCode: 404,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
            body: Buffer.from('Not Found'),
          };
    }

    let body = result.body;
    if (!body && result.file) body = await readFile(result.file);
    if (!body) body = Buffer.alloc(0);

    const responseHeaders = { ...result.headers };
    if (!responseHeaders['content-type'] && result.file) {
      responseHeaders['content-type'] = contentTypeFor(result.file);
    }
    responseHeaders['content-length'] = String(body.length);

    res.writeHead(result.statusCode ?? 200, responseHeaders);
    if (method === 'HEAD') res.end();
    else res.end(body);
    if (log && log.requests !== false) {
      log(`${method} ${url.pathname} -> ${result.statusCode ?? 200}`);
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Erro no emulador.' }));
      if (log) log(`erro no emulador: ${error?.stack ?? error}`);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    port: actualPort,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`,
    server,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export const fileUrlFor = (file) => pathToFileURL(file).href;
