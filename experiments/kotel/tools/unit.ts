// unit.ts: parser checks for kotel.ts, and one synthetic OTLP export to the endpoint in argv[2].
import { normalizeSql, sqlSummary, parseTraceparent, routeOf, parseHttpRequest, Kotel } from "../js/core/kotel.ts";
const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) { console.error("FAIL", a, "!=", b); process.exitCode = 1; } };
eq(normalizeSql("SELECT  option_value FROM wp_options WHERE option_name = 'siteurl' LIMIT 1"), "SELECT option_value FROM wp_options WHERE option_name = ? LIMIT ?");
eq(normalizeSql("SELECT * FROM `wp_posts` WHERE ID IN (1,2, 3) AND x='it''s' AND y = -5 /* c */"), "SELECT * FROM `wp_posts` WHERE ID IN (?) AND x=? AND y = ?");
eq(normalizeSql("INSERT INTO t (a,b) VALUES (1,'x'),(2,'y')"), "INSERT INTO t (a,b) VALUES (?)");
eq(normalizeSql("SELECT t1.id2 FROM wp_2_posts"), "SELECT t1.id2 FROM wp_2_posts");
eq(sqlSummary("SELECT wp_posts.* FROM `wp_posts` WHERE 1"), { op: "SELECT", table: "wp_posts" });
eq(sqlSummary("UPDATE wp_options SET a=?"), { op: "UPDATE", table: "wp_options" });
eq(sqlSummary("INSERT INTO `wp_comments` (a) VALUES (?)"), { op: "INSERT", table: "wp_comments" });
eq(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"), { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", sampled: true });
eq(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), undefined);
eq(routeOf("/wp-json/wp/v2/posts/123?x=1"), "/wp-json/wp/v2/posts/{id}");
eq(parseHttpRequest("GET /a HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 1.2.3.4\r\n\r\n")?.headers.get("x-forwarded-for"), "1.2.3.4");
const url = process.argv[2];
if (url) {
	const k = new Kotel({ endpoint: url, epochOffsetNs: BigInt(Date.now()) * 1000000n });
	const now = 0;
	const root = { id: "1111111111111111", name: "GET /unit", kind: 2 as const, start: now, end: now + 5e6, open: false, tgid: 1, tid: 1, attrs: { "http.request.method": "GET", "http.response.status_code": 200 }, cpuNs: 0, samples: 0, last: 0, kids: 1 };
	const kid = { ...root, id: "2222222222222222", parent: root, name: "SELECT t", kind: 3 as const, start: now + 1e6, end: now + 2e6, attrs: { "db.query.text": "SELECT ?", "kotel.ratio": 0.5 } };
	const tr = "0123456789abcdef0123456789abcdef";
	k.queue.push({ span: root, trace: tr }, { span: kid, trace: tr, parentId: root.id });
	await k.flush();
	console.log(JSON.stringify(k.stats()));
}
console.log(process.exitCode ? "unit: FAIL" : "unit: ok");
