// Static server for the e2e fixture site. The same files are served on two origins:
//   http://localhost:5190  the page under test (localhost is a secure context)
//   http://127.0.0.1:5191  a different registrable domain, for third-party fixture scripts
import { createServer, type RequestListener } from 'node:http';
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

const serveSite: RequestListener = async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://fixture.invalid').pathname);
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
