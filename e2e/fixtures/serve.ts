// Static server for the e2e fixture site. The same files are served on two origins:
//   http://localhost:5190  the page under test (localhost is a secure context)
//   http://127.0.0.1:5191  a different registrable domain, for third-party fixture scripts
//
// Every request other than a GET/HEAD of a static file (form POSTs, fetches to /echo) is recorded
// with its method, URL, referer and body. `GET /__requests?run=<token>` returns the records whose
// URL or referer contains `run=<token>`, so tests running in parallel each see only their own (a
// fixture page loaded as `form.html?run=<token>` sends that token in the referer of its requests).
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('./site/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const ROOT_PREFIX = ROOT.endsWith(sep) ? ROOT : ROOT + sep;

export interface RecordedRequest {
  method: string;
  url: string;
  referer: string;
  body: string;
  /** Only these request headers: content-type and x-fixture ('' when absent). */
  contentType: string;
  xFixture: string;
}

/** Bounded: the oldest records go first. */
const MAX_RECORDS = 5000;
const recorded: RecordedRequest[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

const SUBMITTED = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>submitted</title></head><body><p id="submitted">submitted</p></body></html>';

const serveSite: RequestListener = async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://fixture.invalid');
    const pathname = decodeURIComponent(url.pathname);
    const method = req.method ?? 'GET';
    if (pathname === '/__requests') {
      const token = url.searchParams.get('run') ?? '';
      const mine = token === '' ? [] : recorded.filter((r) => r.url.includes(`run=${token}`) || r.referer.includes(`run=${token}`));
      res.writeHead(200, { 'content-type': TYPES['.json']!, 'cache-control': 'no-store' }).end(JSON.stringify(mine));
      return;
    }
    // Form targets and fetch endpoints: record, then answer with a small page.
    if (pathname.startsWith('/submit') || pathname.startsWith('/echo') || (method !== 'GET' && method !== 'HEAD')) {
      const body = await readBody(req);
      recorded.push({
        method,
        url: req.url ?? '/',
        referer: String(req.headers.referer ?? ''),
        body,
        contentType: String(req.headers['content-type'] ?? ''),
        xFixture: String(req.headers['x-fixture'] ?? ''),
      });
      if (recorded.length > MAX_RECORDS) recorded.shift();
      res.writeHead(200, { 'content-type': TYPES['.html']!, 'cache-control': 'no-store' }).end(SUBMITTED);
      return;
    }
    const file = normalize(join(ROOT, pathname.endsWith('/') ? `${pathname}index.html` : pathname));
    if (!file.startsWith(ROOT_PREFIX)) {
      res.writeHead(403).end();
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
};

function listen(host: string, port: number, optional = false): void {
  const server = createServer(serveSite);
  server.on('error', (err) => {
    if (optional) return; // e.g. no IPv6 loopback on this machine
    throw err;
  });
  server.listen(port, host);
}

// `localhost` may resolve to either loopback address, so the page origin listens on both.
listen('127.0.0.1', 5190);
listen('::1', 5190, true);
listen('127.0.0.1', 5191);
console.warn('Fixture site on http://localhost:5190/ and http://127.0.0.1:5191/');
