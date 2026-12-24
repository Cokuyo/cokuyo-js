import type { CokuyoError } from "../errors.js";
import { NothingLeftError, NotUnderstoodError, ServerError, VariablesError } from "../errors.js";
import { ErrorCode } from "../generated/cokuyo/v1/error_pb.js";
import type { ServerMessage } from "../generated/cokuyo/v1/live_pb.js";
import type { CurrentValue, VariableResult } from "../generated/cokuyo/v1/values_pb.js";
import { type News, readValue, safe, type Value, type VariableRef } from "../values.js";
import { Feed } from "./feed.js";
import type { Answer, Body, Follows } from "./live.js";
import { Names } from "./names.js";

interface Entry {
  readonly name: VariableRef;
  /** It is known after the first answer. */
  id: number | undefined;
  value: Value | undefined;
  isCurrent: boolean;
  /** Why it is not followed. */
  lost: ServerError | undefined;
}

/** Following the last value of some variables. */
export class Latest implements Follows {
  readonly feed = new Feed(() => this.#take());
  readonly isFull = false;
  readonly #interval: number | undefined;
  readonly #entries: readonly Entry[];
  /** The positions of those with news, in the order they changed. */
  readonly #changed = new Set<number>();
  /** The positions of each variable, which the program may name twice. */
  readonly #byId = new Map<number, Set<number>>();
  /** The positions of those to ask for on this connection. */
  #toAsk: number[] = [];
  /** The positions of those in the last request, in the order of its answer. */
  #asked: readonly number[] = [];
  /** Those that cannot be followed, until it is open for the first time. */
  #refused: [VariableRef, ServerError][] | undefined = [];

  constructor(names: readonly VariableRef[], interval: number | undefined) {
    this.#interval = interval;
    this.#entries = names.map((name) => ({
      name,
      id: undefined,
      value: undefined,
      isCurrent: false,
      lost: undefined,
    }));
  }

  #take(): News | undefined {
    for (const position of this.#changed) {
      this.#changed.delete(position);
      const entry = this.#entries[position];
      if (entry?.lost) {
        return { type: "lost", name: entry.name, error: entry.lost };
      }
      if (entry?.id !== undefined) {
        const { name, id, value, isCurrent } = entry;
        return { type: "update", name, id, value, isCurrent };
      }
    }
    return undefined;
  }

  #change(position: number, change: Partial<Entry>): void {
    const entry = this.#entries[position];
    if (entry && !entry.lost) {
      Object.assign(entry, change);
      this.#changed.add(position);
    }
  }

  #lose(position: number, error: ServerError): void {
    const entry = this.#entries[position];
    if (entry) {
      this.#refused?.push([entry.name, error]);
      this.#change(position, { isCurrent: false, lost: error });
    }
  }

  /** The variables of the next request. */
  #nextOnes(): Pick<Names, "ids" | "paths"> {
    const names = new Names();
    let count = 0;
    for (const position of this.#toAsk) {
      const entry = this.#entries[position];
      if (names.isFull) {
        break;
      }
      if (entry) {
        names.add(position, entry.name, entry.id);
      }
      count += 1;
    }
    this.#toAsk = this.#toAsk.slice(count);
    this.#asked = names.positions;
    return { ids: names.ids, paths: names.paths };
  }

  subscribe(subscription: number): Body {
    this.#toAsk = [...this.#entries.keys()].filter((position) => !this.#entries[position]?.lost);
    const value = this.#interval === undefined ? {} : { intervalMs: this.#interval };
    return {
      case: "subscribe",
      value: { subscription, ...this.#nextOnes(), mode: { case: "latest", value } },
    };
  }

  answered(answer: Answer, subscription: number): Body | undefined {
    if (answer.case !== "subscribe" && answer.case !== "addVariables") {
      throw anotherAnswer();
    }
    for (const [position, result] of each(this.#asked, answer.value.variables)) {
      if (result instanceof ServerError) {
        this.#lose(position, result);
        continue;
      }
      const id = safe(result.variable);
      const positions = this.#byId.get(id) ?? new Set();
      this.#byId.set(id, positions.add(position));
      this.#change(position, { id, value: readValue(result.value), isCurrent: true });
    }
    if (this.#toAsk.length > 0) {
      return { case: "addVariables", value: { subscription, ...this.#nextOnes() } };
    }
    const refused = this.#refused;
    this.#refused = undefined;
    if (refused?.length) {
      throw new VariablesError(refused);
    }
    this.#tell();
    return undefined;
  }

  receive(message: ServerMessage["message"]): void {
    if (message.case !== "update") {
      return;
    }
    for (const change of message.value.changes) {
      const value = readValue(change.value);
      for (const position of this.#byId.get(Number(change.variable)) ?? []) {
        this.#change(position, { value });
      }
    }
    for (const removed of message.value.removed) {
      const id = Number(removed);
      for (const position of this.#byId.get(id) ?? []) {
        this.#lose(position, wasRemoved());
      }
      this.#byId.delete(id);
    }
    this.#tell();
  }

  #tell(): void {
    this.feed.changed();
    if (this.#entries.every((entry) => entry.lost)) {
      this.feed.fail(new NothingLeftError());
    }
  }

  lost(): void {
    for (const [position, entry] of this.#entries.entries()) {
      if (entry.isCurrent) {
        this.#change(position, { isCurrent: false });
      }
    }
    this.feed.changed();
  }

  end(error?: CokuyoError): void {
    if (error) {
      this.lost();
      this.feed.fail(error);
    } else {
      this.feed.close();
    }
  }
}

export function anotherAnswer(): NotUnderstoodError {
  return new NotUnderstoodError("it answers something else");
}

/** Why a variable that was removed is not followed. */
export function wasRemoved(): ServerError {
  return new ServerError({ code: ErrorCode.NOT_FOUND, message: "it was removed" });
}

/** What was asked, with what the server says of it, one by one. */
export function each(
  positions: readonly number[],
  results: readonly VariableResult[],
): [position: number, result: CurrentValue | ServerError][] {
  if (positions.length !== results.length) {
    throw new NotUnderstoodError("some variables have no answer");
  }
  return positions.map((position, index) => {
    const result = results[index]?.result;
    switch (result?.case) {
      case "current":
        return [position, result.value];
      case "error":
        return [position, new ServerError(result.value)];
      default:
        throw new NotUnderstoodError("a variable has no answer");
    }
  });
}
