// Run a PHP CLI command in php-wasm 8.4 with the site dir mounted at /site.
// usage: node cli.mjs <site-dir> php-args...
import { loadNodeRuntime, createNodeFsMountHandler } from '@php-wasm/node';
import { PHP } from '@php-wasm/universal';
const [site, ...args] = process.argv.slice(2);
const php = new PHP(await loadNodeRuntime('8.4', { emscriptenOptions: { processId: 1 } }));
php.mkdir('/site'); await php.mount('/site', createNodeFsMountHandler(site));
php.mkdir('/tmp');
const r = await php.cli(['php', ...args], { env: { HOME: '/tmp' } });
r.stdout.pipeTo(new WritableStream({ write(c) { process.stdout.write(c); } }));
r.stderr.pipeTo(new WritableStream({ write(c) { process.stderr.write(c); } }));
const code = await r.exitCode; process.exit(code);
