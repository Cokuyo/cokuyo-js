import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  type CokuyoError,
  InvalidError,
  NotUnderstoodError,
  ServerError,
  WriteUnknownError,
} from "../errors.js";
import type { ServerMessage } from "../generated/cokuyo/v1/live_pb.js";
import type { PublishSchema, ReadingSchema } from "../generated/cokuyo/v1/publish_pb.js";
import type { Quality, Reason } from "../generated/cokuyo/v1/values_pb.js";
import { MAX_ITEMS } from "./names.js";
import { failure } from "./socket.js";
import { after } from "./timer.js";

/** What is said of a variable. */
export type Reading = MessageInitShape<typeof ReadingSchema>;

/** How many may wait for an answer at the same time, so that there is room for the
 * requests too. */
const MAX_SENT = 40;

/** How long to wait before sending again what the server could not store. */
const AGAIN = 1_000;

/** The program, while it waits for an answer. */
interface Waiting {
  /** When it gives up, as `Date.now()` says it. */
  readonly until: number;
  readonly resolve: (unknown: readonly bigint[]) => void;
  readonly reject: (error: CokuyoError) => void;
  readonly stopWaiting: () => void;
}

interface Item {
  readings: readonly Reading[];
  readonly isLate: boolean;
  /** Whether the SDK sends it by itself. */
  readonly isOfTheSdk: boolean;
  /** `undefined` when nobody waits for it, or not any more. */
  waiting: Waiting | undefined;
  /** The number it was sent with, while nobody knows whether it is stored. */
  number: bigint | undefined;
  /** Why the server did not store it the last time. */
  refused: CokuyoError | undefined;
}

/** The connection, seen from what publishes. */
export interface Publishing {
  /** There is something to send. */
  changed(): void;
  /** Why what was never sent has waited too long. */
  whyNot(): CokuyoError;
}

/**
 * What the program of an External driver publishes, numbered one by one so that nothing is
 * stored twice.
 */
export class Publisher {
  #live: Publishing | undefined;
  /** Those to send, in order. */
  #toSend: Item[] = [];
  /** Those that wait for their answer on this connection, in order. */
  #sent: Item[] = [];
  /**
   * How many answers are still to come of those that have to be sent again. Until then a
   * number could be of two of them.
   */
  #void = 0;
  /** The number of the next one. */
  #next = 1n;
  /** Stops the wait after the server could not store one. */
  #stopPause: (() => void) | undefined;
  /**
   * The quality that this program gave to each variable. When it is away, the server marks
   * them as bad.
   */
  readonly #given = new Map<bigint, readonly [Quality, Reason]>();
  /** Why nothing more is sent. */
  #over: CokuyoError | undefined;

  start(live: Publishing): void {
    this.#live = live;
  }

  /** Publishes something. It gives the variables that no longer exist, once the rest is stored. */
  publish(readings: readonly Reading[], isLate: boolean, patience: number): Promise<readonly bigint[]> {
    return new Promise((resolve, reject) => {
      if (this.#over) {
        reject(this.#over);
        return;
      }
      const stopWaiting = after(patience, () => this.#expire(item));
      const waiting = { until: Date.now() + patience, resolve, reject, stopWaiting };
      const item: Item = {
        readings,
        isLate,
        isOfTheSdk: false,
        waiting,
        number: undefined,
        refused: undefined,
      };
      this.#toSend.push(item);
      this.#live?.changed();
    });
  }

  /** How many answers are to come. */
  get inFlight(): number {
    return this.#sent.length + this.#void;
  }

  /** A connection opened, whose server stored them until `last`. */
  opened(last: bigint): void {
    this.#next = last + 1n;
    const waiting = this.#toSend;
    this.#toSend = [];
    for (const item of waiting) {
      if (item.number !== undefined && item.number <= last) {
        this.#stored(item, []);
      } else {
        item.number = undefined;
        this.#toSend.push(item);
      }
    }
    this.#restore();
  }

  /** Gives back the quality of what this program gave, before anything else. */
  #restore(): void {
    const sourceTimeUs = BigInt(Date.now()) * 1000n;
    const readings = Array.from(this.#given, ([variable, [quality, reason]]): Reading => {
      return { variable, reading: { case: "quality", value: { sourceTimeUs, quality, reason } } };
    });
    const items: Item[] = [];
    for (let first = 0; first < readings.length; first += MAX_ITEMS) {
      items.push({
        readings: readings.slice(first, first + MAX_ITEMS),
        isLate: false,
        isOfTheSdk: true,
        waiting: undefined,
        number: undefined,
        refused: undefined,
      });
    }
    this.#toSend = [...items, ...this.#toSend];
  }

  /** The connection is lost: nobody knows which ones are stored until the next one says it. */
  lost(): void {
    // The one that opens has its own of the SDK.
    this.#toSend = [...this.#sent, ...this.#toSend].filter(
      (item) => !item.isOfTheSdk && (item.number !== undefined || item.waiting),
    );
    this.#sent = [];
    this.#void = 0;
    this.#resume();
  }

  #resume(): void {
    this.#stopPause?.();
    this.#stopPause = undefined;
  }

  /** Sends what fits. */
  send(room: number, send: (publish: MessageInitShape<typeof PublishSchema>) => void): void {
    if (this.#void > 0 || this.#stopPause) {
      return;
    }
    let left = Math.min(room, MAX_SENT - this.#sent.length);
    while (left > 0) {
      const item = this.#toSend.shift();
      if (!item) {
        return;
      }
      // The timers do not run while a computer sleeps.
      if (item.waiting && Date.now() >= item.waiting.until) {
        this.#giveUp(item, this.#whyNot());
      }
      if (!item.waiting && !item.isOfTheSdk) {
        continue;
      }
      try {
        send({
          number: this.#next,
          backfill: item.isLate,
          integrations: [{ readings: [...item.readings] }],
        });
      } catch (error) {
        this.#reject(item, failure(error).error);
        continue;
      }
      item.number = this.#next;
      this.#next += 1n;
      this.#sent.push(item);
      left -= 1;
    }
  }

  /** What the server says of one of them. */
  received(message: ServerMessage["message"]): void {
    if (message.case === "stored") {
      const item = this.#answered(message.value.number);
      if (item) {
        this.#sent.splice(this.#sent.indexOf(item), 1);
        this.#stored(item, message.value.unknownVariables);
      }
    } else if (message.case === "notStored") {
      const { number, error } = message.value;
      const item = this.#answered(number);
      if (item) {
        const why = error
          ? new ServerError(error)
          : new NotUnderstoodError("it did not store something without a reason");
        this.#notStored(item, number, why);
      }
    }
  }

  /** That of an answer, unless it was going to be sent again already. */
  #answered(number: bigint): Item | undefined {
    const item = this.#sent.find((item) => item.number === number);
    if (!item) {
      this.#void = Math.max(this.#void - 1, 0);
    }
    return item;
  }

  /** Neither this one nor those after it are stored. */
  #notStored(item: Item, number: bigint, error: CokuyoError): void {
    let again = this.#sent.splice(this.#sent.indexOf(item));
    this.#void += again.length - 1;
    this.#next = number;
    for (const one of again) {
      one.number = undefined;
    }
    if (error instanceof ServerError && error.isRetryable) {
      for (const one of again) {
        one.refused = error;
      }
      this.#stopPause = after(error.retryAfter ?? AGAIN, () => {
        this.#stopPause = undefined;
        this.#live?.changed();
      });
    } else if (!this.#isStillGood(item, error)) {
      again = again.slice(1);
    }
    this.#toSend = [...again, ...this.#toSend];
  }

  /** Whether one that the server does not take can be sent without what is wrong in it. */
  #isStillGood(item: Item, error: CokuyoError): boolean {
    const isServer = error instanceof ServerError;
    const of = isServer && typeof error.target === "number" ? BigInt(error.target) : undefined;
    if (isServer && error.code === "PERMISSION_DENIED" && of !== undefined) {
      this.#given.delete(of);
    }
    if (!item.isOfTheSdk) {
      this.#reject(item, error);
      return false;
    }
    // Without the variable that it may no longer write, the others go on. If it is for
    // another reason, they stay as they were until the program publishes them.
    const before = item.readings.length;
    item.readings = item.readings.filter(({ variable }) => variable !== of);
    return item.readings.length > 0 && item.readings.length < before;
  }

  #stored(item: Item, unknown: readonly bigint[]): void {
    for (const { variable, reading } of item.isLate ? [] : item.readings) {
      if (variable !== undefined && (reading?.case === "value" || reading?.case === "quality")) {
        this.#given.set(variable, [reading.value.quality ?? 0, reading.value.reason ?? 0]);
      }
    }
    for (const variable of unknown) {
      this.#given.delete(variable);
    }
    item.waiting?.stopWaiting();
    item.waiting?.resolve(unknown);
    item.waiting = undefined;
  }

  #reject(item: Item, why: CokuyoError): void {
    item.waiting?.stopWaiting();
    item.waiting?.reject(why);
    item.waiting = undefined;
  }

  /** The program does not wait for it any more, because of this. */
  #giveUp(item: Item, why: CokuyoError): void {
    const isInDoubt = item.number !== undefined;
    this.#reject(item, isInDoubt ? new WriteUnknownError({ cause: why }) : (item.refused ?? why));
  }

  #whyNot(): CokuyoError {
    return this.#live?.whyNot() ?? new InvalidError("the driver is not connected");
  }

  /** The program has waited for it too long. The answer of one that was sent is still to come. */
  #expire(item: Item): void {
    this.#giveUp(item, this.#whyNot());
    // What may be stored keeps its place until the server says it.
    this.#toSend = this.#toSend.filter((one) => one !== item || one.number !== undefined);
  }

  /** Nothing more will be sent. */
  stop(why: CokuyoError): void {
    this.#over = why;
    this.lost();
    for (const item of this.#toSend) {
      this.#giveUp(item, why);
    }
    this.#toSend = [];
  }
}
