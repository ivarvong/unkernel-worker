// node:http or express server. Usage: node server.mjs <port> [express]
import http from "node:http";
import { handle } from "./handler.mjs";
const port = Number(process.argv[2] ?? 8080), mode = process.argv[3] ?? "http";
if (mode === "express") {
  const { default: express } = await import(process.env.EXPRESS_PATH ?? "express");
  const app = express();
  app.get("/api/items/:id", (req, res) => res.json(handle(req.params.id, req.query)));
  app.get("/", (req, res) => res.send("ok"));
  app.listen(port, "127.0.0.1", () => console.log("listening"));
} else {
  http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"); const m = u.pathname.match(/^\/api\/items\/(\w+)$/);
    if (!m) { res.end("ok"); return; }
    const body = JSON.stringify(handle(m[1], Object.fromEntries(u.searchParams)));
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body);
  }).listen(port, "127.0.0.1", () => console.log("listening"));
}
