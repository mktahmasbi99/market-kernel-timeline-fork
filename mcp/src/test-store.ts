export class DisposableStore {
  readonly #rows = new Map<string, string>();

  write(key: string, value: string): void {
    if (!/^codex-test-[A-Za-z0-9._-]{1,60}$/.test(key)) throw new Error('Test keys must start with codex-test-.');
    if (value.length < 1 || value.length > 500) throw new Error('Test values must contain 1–500 characters.');
    this.#rows.set(key, value);
  }

  read(key: string): string | null {
    if (!/^codex-test-[A-Za-z0-9._-]{1,60}$/.test(key)) throw new Error('Test keys must start with codex-test-.');
    return this.#rows.get(key) ?? null;
  }
}
