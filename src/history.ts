import type { MessageInitShape, MessageShape } from "@bufbuild/protobuf";
import type { Auth } from "./auth.js";
import { InvalidError } from "./errors.js";
import {
  HistoryFormat,
  HistoryReadMode,
  type ReadHistoryRequestSchema,
  type ReadHistoryResponseSchema,
  type HistoryInterval as WireInterval,
} from "./generated/cokuyo/v1/history_pb.js";
import { HistoryService } from "./generated/cokuyo/v1/history_service_pb.js";
import {
  type Data,
  type Quality,
  type Reason,
  readQuality,
  readSomeData,
  readValue,
  safe,
  type Value,
  type VariableRef,
  variables,
} from "./values.js";

const HISTORY = HistoryService.method;

/**
 * A moment of the history: a time, or a text as in RFC 3339, such as
 * `"2026-12-19T14:30:00Z"`. Without the `Z` or its offset, as in
 * `"2026-12-19T14:30"` or `"2026-12-19"`, it is of the time zone of the plant.
 */
export type Moment = Date | string;

/** Which part of the history. */
export interface HistoryRange {
  /** The first moment. */
  readonly from: Moment;
  /** The moment after the last one. It is now unless it is given. */
  readonly to?: Moment;
  /**
   * The time zone that says when each day starts, and of the moments that do not say
   * theirs, such as `"America/Bogota"`. It is that of the plant unless it is given.
   */
  readonly timeZone?: string;
}

/** What {@link Client.history} may be told. */
export interface HistoryOptions extends HistoryRange {
  /**
   * Cuts the range into intervals: seconds, minutes or hours that divide a day
   * exactly, such as `"10s"`, `"15m"` or `"6h"`, or one of `"1d"`, `"1w"`, `"1mo"` and
   * `"1y"`.
   */
  readonly every?: string;
  /**
   * How many points of each variable a chart can show, such as its width in pixels:
   * 1,000 unless it is given, and 10,000 at most.
   */
  readonly points?: number;
}

/** What {@link Client.downloadHistory} may be told. */
export interface DownloadOptions extends HistoryRange {
  /** Gives what each interval was like, as {@link HistoryOptions.every}, and not every value. */
  readonly every?: string;
  /** The kind of file: `"csv"` unless it is given. */
  readonly format?: "csv" | "parquet";
}

/** What some variables did in a time range. */
export interface Past {
  /**
   * One for each variable: first those named by id and then those named by path, each
   * in the order of the program.
   */
  readonly series: readonly HistorySeries[];
  /** How long each interval is, such as `"15m"`, if there is any. */
  readonly interval: string | undefined;
  /**
   * From when there is history as detailed as this one, when that is after the start
   * of the range.
   */
  readonly since: Date | undefined;
  /**
   * The times in which the server could not keep the history. What the variables show
   * in them is not to be trusted.
   */
  readonly gaps: readonly HistoryGap[];
  /** The first moment that was read. */
  readonly from: Date;
  /** The moment after the last one. */
  readonly to: Date;
  /** The time zone of the days, such as `"America/Bogota"`. */
  readonly timeZone: string;
}

/** What one variable did. */
export interface HistorySeries {
  readonly id: number;
  /** Its path now. */
  readonly path: string;
  /**
   * The value that it had when the range starts, or the first that is known when its
   * history starts later. Only with `values`, and in the first page.
   */
  readonly before: Value | undefined;
  /** The values that it took, in order. Each one holds until the next. */
  readonly values: readonly Value[];
  /** Or what it did in each interval in which it had some value, in order. */
  readonly intervals: readonly HistoryInterval[];
}

/**
 * What a variable did in one interval. The first and the last one are whole, even if
 * the range starts or ends inside them.
 */
export interface HistoryInterval {
  readonly start: Date;
  /** When it ends, which is when the next one starts. */
  readonly end: Date;
  /** How many values the variable took in it. */
  readonly changes: number;
  /** For how many milliseconds it had a value that can be used: not a bad one. */
  readonly valued: number;
  /** For how many milliseconds its quality was good. */
  readonly good: number;
  /**
   * The average of a number over `valued`, by how long it had each value, or the share
   * of that time that a boolean was true.
   */
  readonly average: number | undefined;
  /** The lowest value of a number. */
  readonly min: Data | undefined;
  /** The highest value of a number. */
  readonly max: Data | undefined;
  /** The value at the end, or now. */
  readonly last: Data | undefined;
  /** The quality at the end, or now. */
  readonly quality: Quality;
  readonly reason: Reason | undefined;
}

/** A time in which the server could not keep the history. */
export interface HistoryGap {
  /** The last moment that is known before it. */
  readonly from: Date;
  /** The first one that is known after it. */
  readonly to: Date;
}

type Request = MessageInitShape<typeof ReadHistoryRequestSchema>;
type Response = MessageShape<typeof ReadHistoryResponseSchema>;

/** What every request of the history says. */
function asked(named: VariableRef | Iterable<VariableRef>, { from, to, timeZone }: HistoryRange) {
  const all = variables(named);
  return {
    ids: all.filter((name) => typeof name === "number").map(BigInt),
    paths: all.filter((name) => typeof name === "string"),
    from: text("from", from),
    to: to === undefined ? "" : text("to", to),
    timeZone: timeZone ?? "",
  };
}

export function text(name: string, moment: Moment): string {
  if (typeof moment === "string") {
    return moment;
  }
  if (!(moment instanceof Date) || Number.isNaN(moment.getTime())) {
    throw new InvalidError(`${name} is a Date or a text such as "2026-12-19"`);
  }
  return moment.toISOString();
}

export async function read(
  auth: Auth,
  named: VariableRef | Iterable<VariableRef>,
  options: HistoryOptions,
): Promise<Past> {
  const { every, points } = options;
  if (points !== undefined && !(Number.isInteger(points) && points > 0 && points < 2 ** 32)) {
    throw new InvalidError(`points is how many a chart shows, not ${points}`);
  }
  const request = { ...asked(named, options), interval: every ?? "", maxPoints: points ?? 0 };
  return past(await auth.ask(HISTORY.readHistory, request));
}

export async function* pages(
  auth: Auth,
  named: VariableRef | Iterable<VariableRef>,
  range: HistoryRange,
): AsyncGenerator<Past, void, undefined> {
  let request: Request = { ...asked(named, range), mode: HistoryReadMode.RAW };
  for (;;) {
    const answer: Response = await auth.ask(HISTORY.readHistory, request);
    yield past(answer);
    if (!answer.nextCursor) {
      return;
    }
    // Every page is of the same range, also when it ends now.
    const [from, to] = [inUtc(answer.fromUs), inUtc(answer.toUs)];
    request = { ...request, from, to, cursor: answer.nextCursor };
  }
}

export async function download(
  auth: Auth,
  named: VariableRef | Iterable<VariableRef>,
  options: DownloadOptions,
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const { every } = options;
  return auth.download(HISTORY.exportHistory, {
    ...asked(named, options),
    interval: every ?? "",
    format: fileFormat(options.format),
  });
}

/** The kind of file that a program asks for. */
export function fileFormat(format: "csv" | "parquet" = "csv"): HistoryFormat {
  if (format !== "csv" && format !== "parquet") {
    throw new InvalidError(`a file is "csv" or "parquet", not ${JSON.stringify(format)}`);
  }
  return format === "csv" ? HistoryFormat.CSV : HistoryFormat.PARQUET;
}

/** With its microseconds, which a `Date` does not have. */
function inUtc(micros: bigint): string {
  const part = ((micros % 1000n) + 1000n) % 1000n;
  const whole = new Date(Number((micros - part) / 1000n)).toISOString();
  return whole.replace("Z", `${String(part).padStart(3, "0")}Z`);
}

export const date = (micros: bigint) => new Date(Number(micros) / 1000);

function past(answer: Response): Past {
  return {
    series: answer.series.map((series) => ({
      id: safe(series.variable),
      path: series.path,
      before: readValue(series.before),
      values: series.values.map(readValue).filter((value) => value !== undefined),
      intervals: series.intervals.map(interval),
    })),
    interval: answer.interval || undefined,
    since: answer.sinceUs === undefined ? undefined : date(answer.sinceUs),
    gaps: answer.gaps.map((gap) => ({ from: date(gap.fromUs), to: date(gap.toUs) })),
    from: date(answer.fromUs),
    to: date(answer.toUs),
    timeZone: answer.timeZone,
  };
}

function interval(wire: WireInterval): HistoryInterval {
  return {
    start: date(wire.startUs),
    end: date(wire.endUs),
    changes: Number(wire.changes),
    valued: Number(wire.valuedUs) / 1000,
    good: Number(wire.goodUs) / 1000,
    average: wire.average,
    min: readSomeData(wire.min)?.data,
    max: readSomeData(wire.max)?.data,
    last: readSomeData(wire.last)?.data,
    ...readQuality(wire.lastQuality, wire.lastReason),
  };
}
