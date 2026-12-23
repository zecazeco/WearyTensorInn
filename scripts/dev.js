// Minimal local server that mimics Vercel: static files from public/,
// the rewrites from vercel.json, and the functions in api/.
// Usage: npm run dev   (set DATABASE_URL to use Postgres, otherwise in-memory)
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = JSON.parse(await readFile(join(root, 'vercel.json'), 'utf8'));
const mw = await import(pathToFileURL(join(root, 'middleware.js')).href);
const mwMatchers = mw.config.matcher.map((m) => new RegExp('^' + m + '$'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };

function decorate(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj, null, 2)); return res; };
  res.send = (body) => { if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(body); return res; };
  return res;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return undefined;
  if (String(req.headers['content-type']).includes('application/json')) { try { return JSON.parse(raw); } catch { return raw; } }
  return raw;
}

export function start(port = Number(process.env.PORT) || 3000) {
  const server = createServer(async (req, res) => {
    decorate(res);
    // Like Vercel, which sets x-real-ip itself and overwrites what the client sent: the inn reads
    // the visitor's address from that header (lib/limits.js), so a client must not choose it.
    // TRUST_PROXY_HEADERS=1 keeps the headers as sent, for a proxy in front that sets them, and for
    // the tests, which play many visitors from one machine.
    if (process.env.TRUST_PROXY_HEADERS !== '1') {
      req.headers['x-real-ip'] = req.socket.remoteAddress || '';
      delete req.headers['x-forwarded-for'];
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      let path = url.pathname;
      // Headers from vercel.json, as Vercel adds them (sources like /(.*) or /.well-known/:path*).
      for (const rule of config.headers || []) {
        const re = new RegExp('^' + rule.source.replace(/:\w+\*/g, '.*') + '$');
        if (re.test(path)) for (const h of rule.headers) res.setHeader(h.key, h.value);
      }
      if (mwMatchers.some((re) => re.test(path))) {
        const out = await mw.default(new Request(url, { method: req.method, headers: req.headers }));
        // A rewrite from the middleware (see rewrite() in @vercel/functions).
        const to = out?.headers?.get('x-middleware-rewrite');
        if (to) {
          const dest = new URL(to, url);
          path = dest.pathname;
          for (const [k, v] of dest.searchParams) url.searchParams.set(k, v);
        }
      }
      let rw = null, params = {};
      for (const r of config.rewrites) {
        const names = [];
        const re = new RegExp('^' + r.source.replace(/:([a-z]+)/gi, (_, n) => { names.push(n); return '([^/]+)'; }) + '$');
        const m = path.match(re);
        if (m) { rw = r; names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); }); break; }
      }
      if (rw) {
        const dest = new URL(rw.destination.replace(/:([a-z]+)/gi, (_, n) => encodeURIComponent(params[n] ?? '')), 'http://localhost');
        path = dest.pathname;
        for (const [k, v] of dest.searchParams) url.searchParams.set(k, v);
      }

      if (path.startsWith('/api/')) {
        // Like Vercel: api/<name>.js if it exists, otherwise the dynamic api/[route].js.
        const exact = join(root, path + '.js');
        const name = path.slice('/api/'.length);
        const dynamic = !(await stat(exact).catch(() => null)) && /^[\w-]+$/.test(name);
        const mod = await import(pathToFileURL(dynamic ? join(root, 'api', '[route].js') : exact).href);
        req.query = Object.fromEntries(url.searchParams);
        if (dynamic) req.query.route = name;
        req.body = await readBody(req);
        return await mod.default(req, res);
      }

      let file = normalize(join(root, 'public', path));
      if (!file.startsWith(join(root, 'public'))) return res.status(403).end();
      if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
      else if (!extname(file) && !(await stat(file).catch(() => null))) file += '.html'; // cleanUrls
      const data = await readFile(file);
      res.setHeader('Content-Type', TYPES[extname(file)] || 'application/octet-stream');
      res.end(data);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ERR_MODULE_NOT_FOUND') return res.status(404).send('Not found');
      console.error(e);
      res.status(500).json({ error: 'The innkeeper tripped over something.' });
    }
  });
  // Only this computer by default: the dev server keeps everything in memory, so it should not be
  // open to the whole network. HOST=0.0.0.0 opens it on purpose.
  return new Promise((resolve) => server.listen(port, process.env.HOST || 'localhost', () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await start();
  console.log(`Weary Tensor Inn open at http://localhost:${s.address().port}`);
}
