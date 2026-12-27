import { InvalidError, NotUnderstoodError, type ServerError } from "./errors.js";
import {
  type CurrentValue,
  Quality as WireQuality,
  Reason as WireReason,
  type Value as WireValue,
} from "./generated/lirays/v1/values_pb.js";

/**
 * A variable, as a program names it: by its path, such as
 * `"/north/line1/temperature"`, or by its id, which never changes.
 */
export type VariableRef = string | number;

/**
 * The data of a value.
 *
 * An integer of LiRAYS has 64 bits. It is a `bigint` only when it is beyond
 * `Number.MAX_SAFE_INTEGER`, where a `number` would be another one.
 */
export type Data = number | bigint | boolean | string;

/** Which of the four types of variable a value is of. */
export type DataType = "int" | "float" | "bool" | "text";

/** Whether a value can be trusted: `"uncertain"` is to use with care. */
export type Quality = "good" | "uncertain" | "bad";

/** Why a value is uncertain or bad, such as `"COMMUNICATION_FAILURE"`. */
export type Reason = Exclude<keyof typeof WireReason, "UNSPECIFIED">;

/** A value of a variable. */
export interface Value {
  readonly data: Data;
  readonly type: DataType;
  /**
   * When it was produced, as its device or whoever wrote it says. It never orders
   * values.
   */
  readonly time: Date;
  /** The same time in microseconds since 1970, which a `Date` does not have. */
  readonly timeUs: number;
  readonly quality: Quality;
  /** Why its quality is what it is, if the server knows. */
  readonly reason: Reason | undefined;
}

/** What a variable has. */
export interface Reading {
  /** The variable, as the program named it. */
  readonly name: VariableRef;
  readonly id: number;
  /** `undefined` when it has had no value yet. */
  readonly value: Value | undefined;
}

/** A write that is stored. */
export interface Stored {
  /** The batch it is in. */
  readonly seq: number;
  /** Its number, which {@link Change.writeId} repeats. */
  readonly writeId: bigint;
}

/** What a variable has now, for `Client.follow`. */
export interface Update extends Reading {
  readonly type: "update";
  /**
   * Whether it is kept up to date. It is not while there is no connection: then
   * each variable is given once more, with what was known. When the connection is
   * back, each one is given with what it has then.
   */
  readonly isCurrent: boolean;
}

/** A variable is no longer followed. */
export interface Lost {
  readonly type: "lost";
  /** The variable, as the program named it. */
  readonly name: VariableRef;
  /**
   * Why, such as `"NOT_FOUND"` when it was removed. Another variable with the same
   * path is a different one.
   */
  readonly error: ServerError;
}

/**
 * What each variable had at the beginning, for `Client.followEvery`. It is the
 * first news, unless the program gave where to begin.
 */
export interface Start {
  readonly type: "start";
  /** One for each variable, in the order the program named them. */
  readonly readings: readonly Reading[];
}

/** A change of a variable. */
export interface Change {
  /** The variable, as the program named it. */
  readonly name: VariableRef;
  readonly id: number;
  /** `undefined` when it is of a type that this version does not know. */
  readonly value: Value | undefined;
  /**
   * The number of the write, when a person or a program wrote it. It is that of
   * {@link Stored.writeId}.
   */
  readonly writeId: bigint | undefined;
  /**
   * Whether it is an old value that arrives late, such as after an outage of a
   * plant gateway. What the variable has now does not change.
   */
  readonly isLate: boolean;
}

/** Changes that happened together. */
export interface Batch {
  readonly type: "batch";
  /** Its number. It only grows, but may skip some. */
  readonly seq: number;
  /** When the server closed it. */
  readonly serverTime: Date;
  /** The changes, in the order they happened. */
  readonly changes: readonly Change[];
}

/**
 * The server may no longer keep some changes, because the program was away for too
 * long or is too slow. It goes on after them. What is missing is in the history.
 */
export interface Gap {
  readonly type: "gap";
  /** The last batch that may be missing. */
  readonly throughSeq: number;
}

/** What `Client.follow` gives. */
export type News = Update | Lost;

/** What `Client.followEvery` gives. */
export type EveryNews = Start | Batch | Gap | Lost;

const QUALITIES: Partial<Record<WireQuality, Quality>> = {
  [WireQuality.GOOD]: "good",
  [WireQuality.UNCERTAIN]: "uncertain",
};

/** `undefined` when its data is of a type that this version does not know. */
export function readValue(value: WireValue | undefined): Value | undefined {
  const data = readSomeData(value?.data);
  if (!value || !data) {
    return undefined;
  }
  const timeUs = Number(value.sourceTimeUs);
  return {
    ...data,
    time: new Date(timeUs / 1000),
    timeUs,
    ...readQuality(value.quality, value.reason),
  };
}

export function readQuality(quality: WireQuality, reason: WireReason): Pick<Value, "quality" | "reason"> {
  const name = WireReason[reason] as keyof typeof WireReason | undefined;
  return {
    // One that is not known is never shown as good.
    quality: QUALITIES[quality] ?? "bad",
    reason: name === "UNSPECIFIED" ? undefined : name,
  };
}

export function writeQuality(
  quality: Quality,
  reason?: Reason,
): { quality: WireQuality; reason: WireReason } {
  const known = { good: WireQuality.GOOD, uncertain: WireQuality.UNCERTAIN, bad: WireQuality.BAD }[quality];
  const why = reason === undefined ? WireReason.UNSPECIFIED : WireReason[reason];
  if (known === undefined) {
    throw new InvalidError(`a quality is "good", "uncertain" or "bad", not ${JSON.stringify(quality)}`);
  }
  if (why === undefined) {
    throw new InvalidError(`${JSON.stringify(reason)} is not a reason for a quality`);
  }
  return { quality: known, reason: why };
}

/** `undefined` when it is of a type that this version does not know. */
export function readSomeData(wire: WireValue["data"]): Pick<Value, "data" | "type"> | undefined {
  return wire?.data.case ? readData(wire.data) : undefined;
}

type WireData = NonNullable<WireValue["data"]>["data"];

function readData(data: Exclude<WireData, { case: undefined }>): Pick<Value, "data" | "type"> {
  switch (data.case) {
    case "intValue": {
      const number = Number(data.value);
      return { type: "int", data: Number.isSafeInteger(number) ? number : data.value };
    }
    case "floatValue":
      return { type: "float", data: data.value };
    case "boolValue":
      return { type: "bool", data: data.value };
    case "textValue":
      return { type: "text", data: data.value };
  }
}

const MAX_INT = 2n ** 63n - 1n;

export function writeData(data: Data): Exclude<WireData, { case: undefined }> {
  switch (typeof data) {
    case "number":
      // A variable of floats takes integers too. One that may have been rounded is
      // not sent as an integer.
      return Number.isSafeInteger(data)
        ? { case: "intValue", value: BigInt(data) }
        : { case: "floatValue", value: data };
    case "bigint":
      if (data > MAX_INT || data < -MAX_INT - 1n) {
        throw new InvalidError(`${data} does not fit in 64 bits`);
      }
      return { case: "intValue", value: data };
    case "boolean":
      return { case: "boolValue", value: data };
    case "string":
      return { case: "textValue", value: data };
    default:
      throw new InvalidError(`a value is a number, a bigint, a boolean or a string, not ${kind(data)}`);
  }
}

export function reading(name: VariableRef, current: CurrentValue): Reading {
  return { name, id: safe(current.variable), value: readValue(current.value) };
}

/** An id or the number of a batch, which count from 1. */
export function safe(number: bigint): number {
  const converted = Number(number);
  if (!Number.isSafeInteger(converted)) {
    throw new NotUnderstoodError(`the number ${number} is too large`);
  }
  return converted;
}

export function checkVariable(name: VariableRef): VariableRef {
  const isGood = typeof name === "string" || (Number.isSafeInteger(name) && name >= 0);
  if (!isGood) {
    throw new InvalidError(`a variable is named by its path or by its id, not by ${kind(name)}`);
  }
  return name;
}

/** The variables that a program names, one or several. */
export function variables(named: VariableRef | Iterable<VariableRef>): VariableRef[] {
  // A text is also an iterable, of its letters.
  const all = typeof named === "object" && named !== null ? [...named] : [named];
  return all.map(checkVariable);
}

function kind(what: unknown): string {
  return typeof what === "number" ? String(what) : what === null ? "null" : typeof what;
}
