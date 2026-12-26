// What does not change between two shoppers, remembered for a moment. A failure is not remembered.
interface Entry {
  value: Promise<unknown>;
  until: number;
}

export class Memo {
  private readonly seen = new Map<string, Entry>();
  constructor(
    private readonly ttlMs: number,
    private readonly max = 1_000,
    private readonly now: () => number = Date.now,
  ) {}

  get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const had = this.seen.get(key);
    if (had !== undefined && had.until > this.now()) {
      return had.value as Promise<T>;
    }
    const value = load();
    this.seen.delete(key);
    if (this.seen.size >= this.max) {
      this.seen.delete(this.seen.keys().next().value as string);
    }
    const entry: Entry = { value, until: this.now() + this.ttlMs };
    this.seen.set(key, entry);
    value.catch(() => {
      if (this.seen.get(key) === entry) this.seen.delete(key);
    });
    return value;
  }
}
