// serve-node.mjs: WordPress on php-wasm 8.4 in Node behind node:http. One PHP instance, requests serialized.
// usage: node serve-node.mjs <site-dir> <port> [opcache: file|shm|off]
import http from 'node:http';
import { loadNodeRuntime, createNodeFsMountHandler } from '@php-wasm/node';
import { PHP, PHPRequestHandler } from '@php-wasm/universal';
const [site, port, oc = 'file', ver = '8.4'] = process.argv.slice(2);
const sapi = process.env.SAPI;
const php = new PHP(await loadNodeRuntime(ver, { emscriptenOptions: { processId: 1 } }));
php.mkdir('/site'); await php.mount('/site', createNodeFsMountHandler(site));
const ini = '/internal/shared/php.ini';
let s = php.readFileAsText(ini);
if (oc === 'shm') s = s.replace('opcache.file_cache_only = 1', 'opcache.file_cache_only = 0');
if (oc === 'off') s = s.replace('opcache.enable = 1', 'opcache.enable = 0');
s += '\ndisplay_errors = 0\nhtml_errors = 0\n' + (process.env.OCLOG ? 'opcache.log_verbosity_level=4\nopcache.error_log=/site/oc.log\n' : '');
php.writeFile(ini, s);
if (sapi) await php.setSapiName(sapi);
const noCookies = { rememberCookiesFromResponseHeaders() {}, getCookieRequestHeader() { return ''; } };
const handler = new PHPRequestHandler({ php, documentRoot: '/site/www', absoluteUrl: `http://localhost:${port}`, cookieStore: noCookies,
  getFileNotFoundAction: () => ({ type: 'internal-redirect', uri: '/index.php' }) });
let chain = Promise.resolve();
http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    chain = chain.then(async () => {
      try {
        const r = await handler.request({ url: req.url, method: req.method, headers: req.headers, body: chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined });
        const h = {}; for (const [k, v] of Object.entries(r.headers)) h[k] = v;
        res.writeHead(r.httpStatusCode, h); res.end(Buffer.from(r.bytes));
      } catch (e) { console.error(e); res.writeHead(500); res.end(String(e)); }
    });
  });
}).listen(+port, '127.0.0.1', () => console.error(`php-wasm ${ver} ${oc} sapi=${sapi||'wasm'} on :${port}`));
