import type { Command, CommandNews } from "../commands.js";
import { InvalidError, type LiraysError, NothingLeftError, ServerError, VariablesError } from "../errors.js";
import type { ServerMessage } from "../generated/lirays/v1/live_pb.js";
import type { Change } from "../generated/lirays/v1/subscription_pb.js";
import { type Lost, readValue, safe, type Value, type VariableRef } from "../values.js";
import { Feed } from "./feed.js";
import { anotherAnswer, each, wasRemoved } from "./latest.js";
import type { Answer, Body, Follows } from "./live.js";
import { Names } from "./names.js";

/** How many commands may wait for the program. */
const MAX_WAITING = 50_000;

/** What arrived for a variable. */
export interface Arrived {
  readonly name: VariableRef;
  readonly id: number;
  readonly value: Value;
  readonly writeId: bigint | undefined;
  readonly seq: bigint;
}

/** What makes a command of it, and what tells the server that it cannot be read. */
export interface Answers {
  command(arrived: Arrived): Command;
  notRead(arrived: Omit<Arrived, "value">): void;
}

interface Entry {
  readonly name: VariableRef;
  id: number | undefined;
  isLost: boolean;
}

/** Taking to a device the new values of some variables. */
export class Commands implements Follows {
  readonly feed = new Feed(() => this.#news.shift());
  readonly isFull = false;
  /** Stops following. */
  stop: () => void = () => {};
  readonly #answers: Answers;
  readonly #entries: readonly Entry[];
  /** How the program named each variable. */
  readonly #names = new Map<number, VariableRef>();
  /** The positions of those in the last request, in the order of its answer. */
  #asked: readonly number[] = [];
  #isFirst = true;
  readonly #news: CommandNews[] = [];

  constructor(names: readonly VariableRef[], answers: Answers) {
    this.#entries = names.map((name) => ({ name, id: undefined, isLost: false }));
    this.#answers = answers;
  }

  subscribe(subscription: number): Body {
    const names = new Names();
    for (const [position, { name, id, isLost }] of this.#entries.entries()) {
      if (!isLost) {
        names.add(position, name, id);
      }
    }
    this.#asked = names.positions;
    const { ids, paths } = names;
    return { case: "subscribe", value: { subscription, ids, paths, mode: { case: "commands", value: {} } } };
  }

  answered(answer: Answer): undefined {
    if (answer.case !== "subscribe") {
      throw anotherAnswer();
    }
    const refused: [Entry, ServerError][] = [];
    for (const [position, result] of each(this.#asked, answer.value.variables)) {
      const entry = this.#entries[position];
      if (!entry) {
        continue;
      }
      if (result instanceof ServerError) {
        refused.push([entry, result]);
        continue;
      }
      entry.id = safe(result.variable);
      if (!this.#names.has(entry.id)) {
        this.#names.set(entry.id, entry.name);
      }
    }
    if (this.#isFirst && refused.length > 0) {
      throw new VariablesError(refused.map(([{ name }, error]) => [name, error]));
    }
    this.#isFirst = false;
    for (const [entry, error] of refused) {
      this.#lose(entry, error);
    }
  }

  receive(message: ServerMessage["message"]): void {
    if (message.case !== "update") {
      return;
    }
    const { batch, changes, removed } = message.value;
    for (const change of changes) {
      this.#arrived(change, batch?.seq ?? 0n);
    }
    if (this.#news.length > MAX_WAITING) {
      this.stop();
      this.feed.fail(new InvalidError("the program is too slow for the commands that arrive"));
      return;
    }
    this.feed.changed();
    const ids = new Set(removed.map(Number));
    for (const entry of this.#entries) {
      if (entry.id !== undefined && ids.has(entry.id)) {
        this.#lose(entry, wasRemoved());
      }
    }
  }

  #arrived({ variable, value, writeId }: Change, seq: bigint): void {
    const id = safe(variable);
    const arrived = { name: this.#names.get(id) ?? id, id, writeId, seq };
    const read = readValue(value);
    if (read) {
      this.#news.push(this.#answers.command({ ...arrived, value: read }));
    } else {
      this.#answers.notRead(arrived);
    }
  }

  #lose(entry: Entry, error: ServerError): void {
    if (!entry.isLost) {
      entry.isLost = true;
      const lost: Lost = { type: "lost", name: entry.name, error };
      this.#news.push(lost);
      this.feed.changed();
    }
    if (this.#entries.every(({ isLost }) => isLost)) {
      this.feed.fail(new NothingLeftError());
    }
  }

  lost(): void {
    // What somebody writes meanwhile is refused, and what is here is still to be done.
  }

  end(error?: LiraysError): void {
    if (error) {
      this.feed.fail(error);
    } else {
      this.feed.close();
    }
  }
}
