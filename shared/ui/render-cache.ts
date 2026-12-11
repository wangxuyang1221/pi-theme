const ENTRY_BYTES = 128;
const ARRAY_BYTES = 32;

/** Charges retained text and estimated entry overhead, not V8 heap or RSS. */
class BudgetCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private lastKey: string | undefined;
  private chargedBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    private readonly limitBytes: number,
    private readonly sizeOf: (value: T) => number,
    private readonly onRemove?: (key: string) => void,
  ) {
    if (!Number.isFinite(limitBytes) || limitBytes < 0) {
      throw new RangeError("Render cache budget must be finite and non-negative");
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  getHit(key: string): T | undefined {
    const cached = this.entries.get(key);
    if (!cached) return undefined;
    if (this.entries.size > 1 && this.lastKey !== key) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      this.lastKey = key;
    }
    this.hits++;
    return cached.value;
  }

  memo(key: string, compute: (previous?: T) => T, usable?: (value: T) => boolean): T {
    const cached = this.entries.get(key);
    if (cached && (!usable || usable(cached.value))) {
      if (this.entries.size > 1 && this.lastKey !== key) {
        this.entries.delete(key);
        this.entries.set(key, cached);
        this.lastKey = key;
      }
      this.hits++;
      return cached.value;
    }
    this.misses++;
    const value = compute(cached?.value);
    const bytes = ENTRY_BYTES + key.length * 2 + this.sizeOf(value);
    if (bytes > this.limitBytes) return value;
    if (cached) {
      this.entries.delete(key);
      this.chargedBytes -= cached.bytes;
    }
    while (this.chargedBytes + bytes > this.limitBytes) {
      const oldest = this.entries.keys().next().value!;
      this.chargedBytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
      if (this.lastKey === oldest) this.lastKey = undefined;
      this.evictions++;
      this.onRemove?.(oldest);
    }
    this.entries.set(key, { value, bytes });
    this.lastKey = key;
    this.chargedBytes += bytes;
    return value;
  }

  delete(key: string): void {
    const cached = this.entries.get(key);
    if (!cached) return;
    this.entries.delete(key);
    if (this.lastKey === key) this.lastKey = undefined;
    this.chargedBytes -= cached.bytes;
    this.onRemove?.(key);
  }

  clear(): void {
    this.entries.clear();
    this.lastKey = undefined;
    this.chargedBytes = 0;
  }

  stats() {
    return { limitBytes: this.limitBytes, chargedBytes: this.chargedBytes, entries: this.entries.size,
      hits: this.hits, misses: this.misses, evictions: this.evictions };
  }
}

function lineBytes(lines: readonly string[]): number {
  let bytes = ARRAY_BYTES;
  for (const line of lines) bytes += ARRAY_BYTES + line.length * 2;
  return bytes;
}

export interface RenderCacheScope {
  readonly active: boolean;
  identity(source: object): number;
  lines(key: string, compute: () => string[]): string[];
  /** Retain variants for one active revision per slot and evict superseded revisions immediately. */
  linesForRevision?(slot: string, revision: number, key: string, compute: () => string[]): string[];
  prefix(key: string, length: number, compute: (index: number) => string): string[];
  count(key: string, compute: () => number): number;
}

/** A single budget shared by all tool rows of an extension instance. */
export class ToolRenderCache {
  private readonly layouts: BudgetCache<string[]>;
  private readonly counts: BudgetCache<number>;
  private readonly revisionSlots = new Map<string, { revision: number; keys: Set<string> }>();
  private readonly keyToSlot = new Map<string, string>();
  private generation = 0;
  private identities = new WeakMap<object, number>();
  private nextIdentity = 0;

  constructor(options: { layoutBytes?: number; countBytes?: number } = {}) {
    this.layouts = new BudgetCache<string[]>(
      options.layoutBytes ?? 16 * 1024 * 1024,
      lineBytes,
      (key) => this.untrackSlotKey(key),
    );
    this.counts = new BudgetCache<number>(options.countBytes ?? 2 * 1024 * 1024, () => 8);
  }

  private untrackSlotKey(key: string): void {
    const slot = this.keyToSlot.get(key);
    if (slot === undefined) return;
    this.keyToSlot.delete(key);
    const tracked = this.revisionSlots.get(slot);
    if (!tracked) return;
    tracked.keys.delete(key);
    if (tracked.keys.size === 0) this.revisionSlots.delete(slot);
  }

  scope(): RenderCacheScope {
    const generation = this.generation;
    const owner = this;
    return {
      get active() { return generation === owner.generation; },
      identity: (source) => {
        let id = this.identities.get(source);
        if (id === undefined) this.identities.set(source, id = this.nextIdentity++);
        return id;
      },
      lines: (key, compute) => generation === this.generation ? this.layouts.memo(key, compute) : compute(),
      linesForRevision: (slot, revision, key, compute) => {
        if (generation !== this.generation) return compute();
        const existing = this.revisionSlots.get(slot);
        if (existing) {
          if (existing.revision === revision && existing.keys.has(key)) {
            const hit = this.layouts.getHit(key);
            if (hit !== undefined) return hit;
          } else if (existing.revision !== revision) {
            if (existing.keys.size === 1) {
              const onlyKey = existing.keys.values().next().value;
              if (onlyKey !== undefined) this.layouts.delete(onlyKey);
            } else {
              for (const staleKey of [...existing.keys]) this.layouts.delete(staleKey);
            }
            this.revisionSlots.delete(slot);
          }
        }
        const value = this.layouts.memo(key, compute);
        if (generation === this.generation && this.layouts.has(key)) {
          if (this.keyToSlot.get(key) !== slot) this.untrackSlotKey(key);
          let tracked = this.revisionSlots.get(slot);
          if (!tracked) {
            tracked = { revision, keys: new Set() };
            this.revisionSlots.set(slot, tracked);
          }
          tracked.keys.add(key);
          this.keyToSlot.set(key, slot);
        }
        return value;
      },
      count: (key, compute) => generation === this.generation ? this.counts.memo(key, compute) : compute(),
      prefix: (key, length, compute) => {
        const grow = (previous?: string[]) => {
          const out = new Array<string>(length);
          const prevLen = previous ? Math.min(previous.length, length) : 0;
          for (let index = 0; index < prevLen; index++) {
            out[index] = previous![index]!;
          }
          for (let index = prevLen; index < length; index++) {
            out[index] = compute(index);
          }
          return out;
        };
        return generation === this.generation ? this.layouts.memo(key, grow, value => value.length >= length) : grow();
      },
    };
  }

  clear(): void {
    this.generation++;
    this.identities = new WeakMap();
    this.revisionSlots.clear();
    this.keyToSlot.clear();
    this.layouts.clear();
    this.counts.clear();
  }

  stats() {
    return {
      layouts: this.layouts.stats(),
      counts: this.counts.stats(),
      revisionSlots: this.revisionSlots.size,
    };
  }
}
