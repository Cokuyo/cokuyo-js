import { type CokuyoError, NothingLeftError, ServerError, VariablesError } from "../errors.js";
import type { ServerMessage } from "../generated/cokuyo/v1/live_pb.js";
import type { BatchInfo } from "../generated/cokuyo/v1/subscription_pb.js";
import {
  type Change,
  type EveryNews,
  type Reading,
  reading,
  readValue,
  safe,
  type VariableRef,
} from "../values.js";
import { Feed } from "./feed.js";
import { anotherAnswer, each, wasRemoved } from "./latest.js";
import type { Answer, Body, Follows } from "./live.js";
import { Names } from "./names.js";

/** How many changes may wait for the program. With more, the server is told to stop,
 * and goes on once the program has taken half of them. */
const MAX_WAITING = 50_000;

interface Entry {
  readonly name: VariableRef;
  id: number | undefined;
  isLost: boolean;
}

/** Following every change of some variables. */
export class Every implements Follows {
  readonly feed = new Feed(() => this.#take());
  /** The last batch that the program has taken. */
  lastSeq: number;
  /** Tells the server to go on. */
  resume: () => void = () => {};
  isFull = false;
  readonly #entries: readonly Entry[];
  /** How the program named each variable. */
  readonly #names = new Map<number, VariableRef>();
  /** The positions of those in the last request, in the order of its answer. */
  #asked: readonly number[] = [];
  /** The last batch that is here in full. */
  #after: number | undefined;
  /** The changes of the batch that is arriving. */
  #batch: Change[] = [];
  #isFirst = true;
  /** What the program has not taken yet, each with the batch that it has in full
   * after it. */
  #news: { readonly news: EveryNews; readonly seq: number }[] = [];
  /** How many of those it has taken. */
  #taken = 0;
  /** How many changes there are in the rest. */
  #changes = 0;

  constructor(names: readonly VariableRef[], after: number | undefined) {
    this.#entries = names.map((name) => ({ name, id: undefined, isLost: false }));
    this.#after = after;
    this.lastSeq = after ?? 0;
  }

  #take(): EveryNews | undefined {
    const next = this.#news[this.#taken];
    if (!next) {
      return undefined;
    }
    this.#taken += 1;
    // Taking the first of a long array each time would be slow.
    if (this.#taken * 2 >= this.#news.length) {
      this.#news = this.#news.slice(this.#taken);
      this.#taken = 0;
    }
    if (next.news.type === "batch") {
      this.#changes -= next.news.changes.length;
    }
    this.lastSeq = Math.max(this.lastSeq, next.seq);
    if (this.isFull && this.#changes <= MAX_WAITING / 2) {
      this.isFull = false;
      this.resume();
    }
    return next.news;
  }

  #add(news: EveryNews): void {
    if (news.type === "batch") {
      this.#changes += news.changes.length;
    }
    this.#news.push({ news, seq: this.#after ?? 0 });
    this.feed.changed();
    if (this.#changes > MAX_WAITING) {
      this.isFull = true;
      this.#batch = [];
    }
  }

  #lose(entry: Entry, error: ServerError): void {
    if (!entry.isLost) {
      entry.isLost = true;
      this.#add({ type: "lost", name: entry.name, error });
    }
    if (this.#entries.every(({ isLost }) => isLost)) {
      this.feed.fail(new NothingLeftError());
    }
  }

  /** Everything until this batch is here. */
  #reach(seq: number): void {
    this.#after = Math.max(this.#after ?? 0, seq);
  }

  subscribe(subscription: number): Body {
    const names = new Names();
    for (const [position, { name, id, isLost }] of this.#entries.entries()) {
      if (!isLost) {
        names.add(position, name, id);
      }
    }
    this.#asked = names.positions;
    const value = this.#after === undefined ? {} : { afterSeq: BigInt(this.#after) };
    const { ids, paths } = names;
    return { case: "subscribe", value: { subscription, ids, paths, mode: { case: "every", value } } };
  }

  answered(answer: Answer): undefined {
    if (answer.case !== "subscribe") {
      throw anotherAnswer();
    }
    const results = each(this.#asked, answer.value.variables);
    const start: [position: number, reading: Reading][] = [];
    const refused: [Entry, ServerError][] = [];
    for (const [position, result] of results) {
      const entry = this.#entries[position];
      if (!entry) {
        continue;
      }
      if (result instanceof ServerError) {
        refused.push([entry, result]);
        continue;
      }
      const has = reading(entry.name, result);
      entry.id = has.id;
      if (!this.#names.has(has.id)) {
        this.#names.set(has.id, entry.name);
      }
      start.push([position, has]);
    }
    if (this.#isFirst && refused.length > 0) {
      throw new VariablesError(refused.map(([{ name }, error]) => [name, error]));
    }
    const isFromNow = this.#after === undefined;
    this.#reach(safe(answer.value.afterSeq));
    if (this.#isFirst && isFromNow) {
      start.sort(([one], [other]) => one - other);
      this.#add({ type: "start", readings: start.map(([, reading]) => reading) });
    }
    this.#isFirst = false;
    for (const [entry, error] of refused) {
      this.#lose(entry, error);
    }
  }

  receive(message: ServerMessage["message"]): void {
    if (message.case === "gap") {
      const throughSeq = safe(message.value.throughSeq);
      this.#batch = [];
      this.#reach(throughSeq);
      this.#add({ type: "gap", throughSeq });
    } else if (message.case === "update") {
      const { batch, changes, removed } = message.value;
      for (const change of changes) {
        const id = safe(change.variable);
        this.#batch.push({
          name: this.#names.get(id) ?? id,
          id,
          value: readValue(change.value),
          writeId: change.writeId,
          isLate: change.backfill,
        });
      }
      if (batch && !batch.more) {
        this.#complete(batch);
      }
      const ids = new Set(removed.map(Number));
      for (const entry of this.#entries) {
        if (entry.id !== undefined && ids.has(entry.id)) {
          this.#lose(entry, wasRemoved());
        }
      }
    }
  }

  #complete(batch: BatchInfo): void {
    const seq = safe(batch.seq);
    const changes = this.#batch;
    this.#batch = [];
    this.#reach(seq);
    if (changes.length > 0) {
      const serverTime = new Date(Number(batch.serverTimeUs) / 1000);
      this.#add({ type: "batch", seq, serverTime, changes });
    }
  }

  lost(): void {
    // It arrives again from its beginning.
    this.#batch = [];
  }

  end(error?: CokuyoError): void {
    if (error) {
      this.feed.fail(error);
    } else {
      this.feed.close();
    }
  }
}
