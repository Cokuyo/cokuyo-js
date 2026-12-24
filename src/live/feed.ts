interface Waiting<T> {
  resolve(result: IteratorResult<T, undefined>): void;
  reject(error: Error): void;
}

/** What a program follows, from the side of the program. */
export class Feed<T> {
  /** Takes the next news, if there is any. */
  readonly #take: () => T | undefined;
  readonly #waiting: Waiting<T>[] = [];
  /** Why there will be no more: an error, or nothing when the program closed it. */
  #end: { readonly error: Error | undefined } | undefined;

  constructor(take: () => T | undefined) {
    this.#take = take;
  }

  /** There may be more news, or no more. */
  changed(): void {
    for (let waiting = this.#waiting[0]; waiting; waiting = this.#waiting[0]) {
      const news = this.#end && !this.#end.error ? undefined : this.#take();
      if (news !== undefined) {
        waiting.resolve({ done: false, value: news });
      } else if (this.#end?.error) {
        waiting.reject(this.#end.error);
      } else if (this.#end) {
        waiting.resolve({ done: true, value: undefined });
      } else {
        return;
      }
      this.#waiting.shift();
    }
  }

  /** There will be no more, after those that are waiting. */
  fail(error: Error): void {
    this.#end ??= { error };
    this.changed();
  }

  /** The program wants no more. */
  close(): void {
    this.#end = { error: undefined };
    this.changed();
  }

  next(): Promise<IteratorResult<T, undefined>> {
    return new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.changed();
    });
  }
}
