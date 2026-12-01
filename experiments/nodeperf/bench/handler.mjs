// The request handler logic shared by node:http, express and the workerd isolate.
export function handle(id, query) {
  const n = Number(query.n ?? 20);
  const items = [];
  for (let i = 0; i < n; i++) items.push({ id: `${id}-${i}`, title: `Item ${i} of ${id}`, score: (i * 37) % 101, tags: ["x", "y", String(i % 5)] });
  items.sort((a, b) => b.score - a.score);
  return { id, count: items.length, top: items.slice(0, 10), q: query };
}
