// Tiny dev server: serves this folder on localhost and appends page log lines
// POSTed to /log into dev-log.txt (so the flasher can be debugged from a terminal).
import { createServer } from 'node:http';
import { readFile, appendFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 8765);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.bin': 'application/octet-stream', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.uf2': 'application/octet-stream' };

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/log') {
    let body = '';
    for await (const c of req) body += c;
    await appendFile(join(root, 'dev-log.txt'), body.endsWith('\n') ? body : body + '\n');
    res.writeHead(204).end();
    return;
  }
  // /cors/<host>/<path>: relay the Flipper update servers, which send no CORS headers yet.
  const m = url.pathname.match(/^\/cors\/(indexer|cdn-update)\.flipper\.net\.flipp\.dev(\/.*)$/);
  if (m) {
    try {
      const r = await fetch(`https://${m[1]}.flipper.net.flipp.dev${m[2]}`, { method: req.method, headers: { 'accept-encoding': 'identity' } });
      const h = { 'cache-control': 'no-store' };
      for (const k of ['content-type', 'content-length']) if (r.headers.get(k)) h[k] = r.headers.get(k);
      res.writeHead(r.status, h);
      if (req.method === 'HEAD' || !r.body) { res.end(); return; }
      for await (const c of r.body) res.write(c);
      res.end();
    } catch (e) {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(e));
    }
    return;
  }
  const path = normalize(join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
  if (!path.startsWith(root)) { res.writeHead(403).end(); return; }
  try {
    const data = await readFile(path);
    res.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}`));
