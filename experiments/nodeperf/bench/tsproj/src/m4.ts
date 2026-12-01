export interface Rec4<T extends string | number> { id: T; name: string; tags: readonly string[]; meta?: Record<string, unknown> }
export type Result4<T> = { ok: true; value: T } | { ok: false; error: string };
export class Store4<K extends string | number, V extends Rec4<K>> {
  private m = new Map<K, V>();
  put(v: V): Result4<V> { if (this.m.has(v.id)) return { ok: false, error: "dup" }; this.m.set(v.id, v); return { ok: true, value: v }; }
  get(k: K): V | undefined { return this.m.get(k); }
  query<R>(pred: (v: V) => boolean, map: (v: V) => R): R[] { return [...this.m.values()].filter(pred).map(map); }
  *[Symbol.iterator](): IterableIterator<[K, V]> { yield* this.m.entries(); }
}
export function group4<T, K extends PropertyKey>(xs: readonly T[], key: (x: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of xs) (out[key(x)] ??= []).push(x);
  return out;
}
export type DeepPartial4<T> = { [P in keyof T]?: T[P] extends object ? DeepPartial4<T[P]> : T[P] };
export function merge4<T extends object>(a: T, b: DeepPartial4<T>): T { return { ...a, ...(b as T) }; }
export const enumLike4 = { A: "a", B: "b", C: "c" } as const;
export type EnumLike4 = (typeof enumLike4)[keyof typeof enumLike4];
export function parse4(s: string): Result4<number[]> { const xs = s.split(",").map(Number); return xs.some(Number.isNaN) ? { ok: false, error: s } : { ok: true, value: xs }; }
