export interface Rec3<T extends string | number> { id: T; name: string; tags: readonly string[]; meta?: Record<string, unknown> }
export type Result3<T> = { ok: true; value: T } | { ok: false; error: string };
export class Store3<K extends string | number, V extends Rec3<K>> {
  private m = new Map<K, V>();
  put(v: V): Result3<V> { if (this.m.has(v.id)) return { ok: false, error: "dup" }; this.m.set(v.id, v); return { ok: true, value: v }; }
  get(k: K): V | undefined { return this.m.get(k); }
  query<R>(pred: (v: V) => boolean, map: (v: V) => R): R[] { return [...this.m.values()].filter(pred).map(map); }
  *[Symbol.iterator](): IterableIterator<[K, V]> { yield* this.m.entries(); }
}
export function group3<T, K extends PropertyKey>(xs: readonly T[], key: (x: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of xs) (out[key(x)] ??= []).push(x);
  return out;
}
export type DeepPartial3<T> = { [P in keyof T]?: T[P] extends object ? DeepPartial3<T[P]> : T[P] };
export function merge3<T extends object>(a: T, b: DeepPartial3<T>): T { return { ...a, ...(b as T) }; }
export const enumLike3 = { A: "a", B: "b", C: "c" } as const;
export type EnumLike3 = (typeof enumLike3)[keyof typeof enumLike3];
export function parse3(s: string): Result3<number[]> { const xs = s.split(",").map(Number); return xs.some(Number.isNaN) ? { ok: false, error: s } : { ok: true, value: xs }; }
