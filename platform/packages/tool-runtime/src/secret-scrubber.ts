const MIN_SECRET_LENGTH = 6;

interface ScrubberEntry {
  readonly needle: string;
  readonly replacement: string;
}

/**
 * 运行期动态明文脱敏器：登记本次任务解密的所有凭据明文（含原串、URL 编码与 Base64 编码），
 * 在写入日志、工具返回、产物或通知正文前统一替换为 `[REDACTED:vault:<name>]`。
 */
export class SecretScrubber {
  readonly #entries = new Map<string, string>();
  #sortedCache: readonly ScrubberEntry[] | undefined;

  register(name: string, plaintext: string): void {
    if (typeof plaintext !== 'string' || plaintext.length < MIN_SECRET_LENGTH) return;
    const replacement = `[REDACTED:vault:${name}]`;
    const candidates = [
      plaintext,
      encodeURIComponent(plaintext),
      Buffer.from(plaintext, 'utf8').toString('base64'),
    ];
    let changed = false;
    for (const candidate of candidates) {
      if (candidate.length >= MIN_SECRET_LENGTH && !this.#entries.has(candidate)) {
        this.#entries.set(candidate, replacement);
        changed = true;
      }
    }
    if (changed) this.#sortedCache = undefined;
  }

  get size(): number {
    return this.#entries.size;
  }

  #sortedEntries(): readonly ScrubberEntry[] {
    if (this.#sortedCache !== undefined) return this.#sortedCache;
    this.#sortedCache = [...this.#entries.entries()]
      .sort((a, b) => b[0].length - a[0].length)
      .map(([needle, replacement]) => ({ needle, replacement }));
    return this.#sortedCache;
  }

  scrub(text: string): string {
    if (this.#entries.size === 0 || text.length === 0) return text;
    let out = text;
    for (const { needle, replacement } of this.#sortedEntries()) {
      if (out.includes(needle)) {
        out = out.split(needle).join(replacement);
      }
    }
    return out;
  }

  scrubUnknown<T>(value: T): T {
    if (this.#entries.size === 0 || value === null || value === undefined) return value;
    if (typeof value === 'string') return this.scrub(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.scrubUnknown(item)) as T;
    if (typeof value === 'object') {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        next[k] = this.scrubUnknown(v);
      }
      return next as T;
    }
    return value;
  }
}
