export interface Rec2<T extends string | number> { id: T; name: string; tags: readonly string[]; meta?: Record<string, unknown> }
export type Result2<T> = { ok: true; value: T } | { ok: false; error: string };
export class Store2<K extends string | number, V extends Rec2<K>> {
  private m = new Map<K, V>();
  put(v: V): Result2<V> { if (this.m.has(v.id)) return { ok: false, error: "dup" }; this.m.set(v.id, v); return { ok: true, value: v }; }
  get(k: K): V | undefined { return this.m.get(k); }
  query<R>(pred: (v: V) => boolean, map: (v: V) => R): R[] { return [...this.m.values()].filter(pred).map(map); }
  *[Symbol.iterator](): IterableIterator<[K, V]> { yield* this.m.entries(); }
}
export function group2<T, K extends PropertyKey>(xs: readonly T[], key: (x: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of xs) (out[key(x)] ??= []).push(x);
  return out;
}
export type DeepPartial2<T> = { [P in keyof T]?: T[P] extends object ? DeepPartial2<T[P]> : T[P] };
export function merge2<T extends object>(a: T, b: DeepPartial2<T>): T { return { ...a, ...(b as T) }; }
export const enumLike2 = { A: "a", B: "b", C: "c" } as const;
export type EnumLike2 = (typeof enumLike2)[keyof typeof enumLike2];
export function parse2(s: string): Result2<number[]> { const xs = s.split(",").map(Number); return xs.some(Number.isNaN) ? { ok: false, error: s } : { ok: true, value: xs }; }
