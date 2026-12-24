import type { VariableRef } from "../values.js";

/** The most variables that a request may name. */
export const MAX_ITEMS = 10_000;

/** How many letters of paths go in a request. The server takes several times more. */
const MAX_LETTERS = 512 * 1024;

/**
 * The variables that a request names, each with its position among those of the
 * program.
 */
export class Names {
  readonly ids: bigint[] = [];
  readonly paths: string[] = [];
  readonly #withId: number[] = [];
  readonly #withPath: number[] = [];
  #letters = 0;

  /**
   * The id goes first when it is known: what has moved is still the same, and
   * another may have its path.
   */
  add(position: number, name: VariableRef, id?: number): void {
    const named = id ?? name;
    if (typeof named === "number") {
      this.ids.push(BigInt(named));
      this.#withId.push(position);
    } else {
      this.#letters += named.length;
      this.paths.push(named);
      this.#withPath.push(position);
    }
  }

  get isFull(): boolean {
    return this.ids.length + this.paths.length >= MAX_ITEMS || this.#letters >= MAX_LETTERS;
  }

  /**
   * The positions in the order of the answer, which is first the ids and then the
   * paths.
   */
  get positions(): number[] {
    return [...this.#withId, ...this.#withPath];
  }
}
