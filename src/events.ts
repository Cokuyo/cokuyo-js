import type { MessageInitShape, MessageShape } from "@bufbuild/protobuf";
import type { Auth } from "./auth.js";
import { type ErrorCode, InvalidError } from "./errors.js";
import { type AutomaticMessage, AlarmPriority as WirePriority } from "./generated/lirays/v1/alarm_pb.js";
import { ErrorCode as WireErrorCode } from "./generated/lirays/v1/error_pb.js";
import {
  EventAuthorKind,
  EventChainProblemKind,
  EventOrder,
  type ReadEventsRequestSchema,
  type ReadEventsResponseSchema,
  type EventAuthor as WireAuthor,
  EventCategory as WireCategory,
  type Event as WireEvent,
  EventJournal as WireJournal,
  EventPlace as WirePlace,
} from "./generated/lirays/v1/events_pb.js";
import { EventsService } from "./generated/lirays/v1/events_service_pb.js";
import { date, fileFormat, type Moment, text } from "./history.js";
import { safe } from "./values.js";

const EVENTS = EventsService.method;

/** How many events a search gives when the program does not say. */
const LIMIT = 100;

/** How many events a page has at most. */
const PAGE = 1000;

/** The names of an enum as this SDK writes them, such as `"local_administrator"`. */
type Named<T> = Lowercase<Exclude<keyof T, "UNSPECIFIED"> & string>;

/**
 * What an event is about. `"action"`, `"configuration"` and `"access"` are the audit
 * trail, which needs the permission `Audit`.
 */
export type EventCategory = Named<typeof WireCategory>;

/** The journal that keeps an event: `"operation"` or `"audit"`. */
export type EventJournal = Named<typeof WireJournal>;

/** How urgent an alarm is. */
export type AlarmPriority = Named<typeof WirePriority>;

/** Which events. Without any of these, all those that the account may read. */
export interface EventFilter {
  /** Only from this moment on. */
  readonly from?: Moment;
  /** Only before this moment. */
  readonly to?: Moment;
  /**
   * The time zone of the moments that do not say theirs, such as `"America/Bogota"`. It
   * is that of the plant unless it is given.
   */
  readonly timeZone?: string;
  /** Only of these categories. */
  readonly categories?: Iterable<EventCategory>;
  /** Only of these kinds, such as `"write"` or `"login"`. */
  readonly kinds?: Iterable<string>;
  /** Only about a variable, or about a folder and everything in it. */
  readonly path?: string;
  /** Only alarms with this priority or a higher one. */
  readonly minPriority?: AlarmPriority;
  /** Only what the account with this id did. */
  readonly account?: number;
  /** Only what the integration with this id did. */
  readonly integration?: number;
}

/** What {@link Client.eventPages} may be told. */
export interface EventPagesOptions extends EventFilter {
  /** Gives the oldest first, instead of the newest. */
  readonly oldestFirst?: boolean;
}

/** What {@link Client.events} may be told. */
export interface EventsOptions extends EventPagesOptions {
  /** How many events it gives at most: 100 unless it is given. */
  readonly limit?: number;
}

/** What {@link Client.downloadEvents} may be told. */
export interface DownloadEventsOptions extends EventFilter {
  /** The kind of file: `"csv"` unless it is given. */
  readonly format?: "csv" | "parquet";
}

/** Something that happened. */
export interface PlantEvent {
  /** `undefined` when this version does not know it. */
  readonly category: EventCategory | undefined;
  /**
   * What happened, such as `"alarm_active"`, `"write"`, `"variable_changed"`,
   * `"integration_failed"` or `"login"`. A server may have more than those that a
   * version of the SDK knows.
   */
  readonly kind: string;
  /** When the server stored it. */
  readonly time: Date;
  /** When it happened, if that is not the same. */
  readonly happened: Date | undefined;
  readonly author: EventAuthor;
  /** The path that it is about, as it was then. */
  readonly path: string | undefined;
  /** The id of the variable. */
  readonly variable: number | undefined;
  /** The id of the folder. */
  readonly folder: number | undefined;
  /** The id of the alarm. */
  readonly alarm: number | undefined;
  readonly priority: AlarmPriority | undefined;
  /** What people read of the alarm. */
  readonly message: string | undefined;
  /**
   * What `message` says, when the server built it. `undefined` when somebody wrote it, and
   * in the events that an older server stored.
   */
  readonly automatic: AutomaticMessage | undefined;
  /** What it is about, when it is not in the tree, such as an integration. */
  readonly object: EventObject | undefined;
  /**
   * What there was before: the value of a write, such as `21.5`, or the variable or the
   * settings that were changed.
   */
  readonly before: unknown;
  /** What there is after it, in the same way. */
  readonly after: unknown;
  /** The rest, which depends on `kind`. */
  readonly details: unknown;
  /** Why it was refused, if it was. */
  readonly refused: ErrorCode | undefined;
  /** How many times the same was refused, when it is told only once. */
  readonly times: number;
  /** Why the device did not take a write. */
  readonly failure: string | undefined;
  /** The seq of its batch, which says what came first. */
  readonly seq: number;
  readonly journal: EventJournal | undefined;
  /** Its place in the chain of its journal, from 1. */
  readonly number: number;
  /** Its hash there: SHA-256, in hexadecimal. */
  readonly hash: string;
}

/** Who did something, and from where. */
export interface EventAuthor {
  /** `undefined` when this version does not know it. */
  readonly kind: Named<typeof EventAuthorKind> | undefined;
  /** The id of the account or of the integration. */
  readonly id: number | undefined;
  /**
   * The name of the account then, that of the integration now, or the user of the
   * machine.
   */
  readonly name: string | undefined;
  readonly place: Named<typeof WirePlace> | undefined;
  /** The network address. */
  readonly address: string | undefined;
  /** The id of the screen or of the plant gateway. */
  readonly placeId: number | undefined;
  /** The name of the screen then. */
  readonly placeName: string | undefined;
}

/** Something that is not in the tree, such as an integration or a setting. */
export interface EventObject {
  /** What it is, such as `"integration"`, `"conversion_profile"` or `"setting"`. */
  readonly kind: string;
  /** Its id. A setting has none. */
  readonly id: number | undefined;
  /** Its name then, or the key of the setting, such as `"history.raw_retention"`. */
  readonly name: string;
}

/** What was found in the chain of a journal. */
export interface Verified {
  /**
   * From which entry it was checked, in the form of `last`. When it is not the one that
   * was given, that one is no longer kept.
   */
  readonly since: string;
  /** How many entries were checked. */
  readonly entries: number;
  /**
   * The last one that is good: its number, `_` and its hash. Whoever keeps it outside
   * the server can give it to {@link Client.verifyEvents} another day.
   */
  readonly last: string;
  /** When the server stored it. `undefined` when no entry was checked. */
  readonly lastTime: Date | undefined;
  /** The first thing that is wrong, if there is any. Nothing after it was checked. */
  readonly problem: ChainProblem | undefined;
}

/** Something wrong in the chain of a journal. */
export interface ChainProblem {
  /** `undefined` when this version does not know it. */
  readonly kind: Named<typeof EventChainProblemKind> | undefined;
  /** The number of the first entry that has it. */
  readonly first: number;
  /** The number of the last one. */
  readonly last: number;
  /** An explanation in English, for people. */
  readonly message: string;
}

type Names = Readonly<Record<string, string | number>>;
type Request = MessageInitShape<typeof ReadEventsRequestSchema>;
type Response = MessageShape<typeof ReadEventsResponseSchema>;

/** The name of a value of an enum. */
function name<T extends Names>(names: T, value: number): Named<T> | undefined {
  const found = names[value];
  return typeof found === "string" && value !== 0 ? (found.toLowerCase() as Named<T>) : undefined;
}

/** The value of an enum that a program names. */
function named(names: Names, what: string, value: string): number {
  const found = names[value.toUpperCase()];
  if (typeof found !== "number" || found === 0 || value !== value.toLowerCase()) {
    throw new InvalidError(`there is no ${what} ${JSON.stringify(value)}`);
  }
  return found;
}

/** What every search says. */
function asked(filter: EventFilter) {
  const { from, to, timeZone, categories = [], kinds = [], path, minPriority } = filter;
  const { account, integration } = filter;
  return {
    from: from === undefined ? "" : text("from", from),
    to: to === undefined ? "" : text("to", to),
    timeZone: timeZone ?? "",
    categories: [...categories].map((one): WireCategory => named(WireCategory, "category", one)),
    kinds: [...kinds],
    path: path ?? "",
    minPriority: minPriority === undefined ? WirePriority.UNSPECIFIED : priorityNamed(minPriority),
    ...(account === undefined ? {} : { account: BigInt(account) }),
    ...(integration === undefined ? {} : { integration: BigInt(integration) }),
  };
}

export async function read(auth: Auth, options: EventsOptions): Promise<PlantEvent[]> {
  const { limit = LIMIT } = options;
  if (!(Number.isSafeInteger(limit) && limit > 0)) {
    throw new InvalidError(`limit is how many events to give, not ${limit}`);
  }
  const found: PlantEvent[] = [];
  let cursor: string | undefined = "";
  while (cursor !== undefined && found.length < limit) {
    const page = await ask(auth, options, Math.min(limit - found.length, PAGE), cursor);
    found.push(...page.events);
    cursor = page.next;
  }
  return found;
}

export async function* pages(
  auth: Auth,
  options: EventPagesOptions,
): AsyncGenerator<readonly PlantEvent[], void, undefined> {
  let cursor: string | undefined = "";
  while (cursor !== undefined) {
    const page: { events: PlantEvent[]; next: string | undefined } = await ask(auth, options, PAGE, cursor);
    yield page.events;
    cursor = page.next;
  }
}

async function ask(auth: Auth, options: EventPagesOptions, pageSize: number, cursor: string) {
  const order = options.oldestFirst ? EventOrder.OLDEST_FIRST : EventOrder.UNSPECIFIED;
  const request: Request = { ...asked(options), order, pageSize, cursor };
  const answer: Response = await auth.ask(EVENTS.readEvents, request);
  return { events: answer.events.map(event), next: answer.nextCursor || undefined };
}

export async function download(
  auth: Auth,
  options: DownloadEventsOptions,
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const format = fileFormat(options.format);
  return auth.download(EVENTS.exportEvents, { ...asked(options), format });
}

export async function authors(auth: Auth): Promise<EventAuthor[]> {
  const { authors } = await auth.ask(EVENTS.listEventAuthors, {});
  return authors.map(eventAuthor);
}

export async function verify(auth: Auth, journal: EventJournal, since: string): Promise<Verified> {
  const wireJournal: WireJournal = named(WireJournal, "journal", journal);
  let after = since;
  let first: string | undefined;
  let entries = 0;
  let lastTime: Date | undefined;
  for (;;) {
    const part = await auth.ask(EVENTS.verifyEvents, { journal: wireJournal, after });
    first ??= part.after;
    entries += safe(part.entries);
    lastTime = part.lastUs === undefined ? lastTime : date(part.lastUs);
    const { complete, last, problem } = part;
    if (complete || problem) {
      const found = problem && {
        kind: name(EventChainProblemKind, problem.kind),
        first: safe(problem.first),
        last: safe(problem.last),
        message: problem.message,
      };
      return { since: first, entries, last, lastTime, problem: found };
    }
    after = last;
  }
}

const id = (wire: bigint | undefined) => (wire === undefined ? undefined : safe(wire));

/** What a JSON text says. An integer that a `number` cannot tell exactly is a `bigint`. */
function json(text: string): unknown {
  if (text === "") {
    return undefined;
  }
  if (/^-?\d+$/.test(text) && !Number.isSafeInteger(Number(text))) {
    return BigInt(text);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function priorityName(priority: WirePriority): AlarmPriority | undefined {
  return name(WirePriority, priority);
}

export function priorityNamed(priority: AlarmPriority): WirePriority {
  return named(WirePriority, "priority", priority);
}

export function eventAuthor(author: WireAuthor | undefined): EventAuthor {
  return {
    kind: name(EventAuthorKind, author?.kind ?? 0),
    id: id(author?.id),
    name: author?.name || undefined,
    place: name(WirePlace, author?.place ?? 0),
    address: author?.address || undefined,
    placeId: id(author?.placeId),
    placeName: author?.placeName || undefined,
  };
}

function event(wire: WireEvent): PlantEvent {
  const { author, object } = wire;
  return {
    category: name(WireCategory, wire.category),
    kind: wire.kind,
    time: date(wire.timeUs),
    happened: wire.happenedUs === undefined ? undefined : date(wire.happenedUs),
    author: eventAuthor(author),
    path: wire.path || undefined,
    variable: id(wire.variable),
    folder: id(wire.folder),
    alarm: id(wire.alarm),
    priority: priorityName(wire.priority),
    message: wire.message || undefined,
    automatic: wire.automatic,
    object: object && { kind: object.kind, id: id(object.id), name: object.name },
    before: json(wire.before),
    after: json(wire.after),
    details: json(wire.details),
    refused: refused(wire.refused),
    times: wire.times,
    failure: wire.failure || undefined,
    seq: safe(wire.seq),
    journal: name(WireJournal, wire.journal),
    number: safe(wire.number),
    hash: wire.hash,
  };
}

/** One that is newer than the client is `"INTERNAL"`, as in a `ServerError`. */
function refused(code: WireErrorCode | undefined): ErrorCode | undefined {
  if (code === undefined) {
    return undefined;
  }
  const known = (WireErrorCode[code] ?? "UNSPECIFIED") as keyof typeof WireErrorCode;
  return known === "UNSPECIFIED" ? "INTERNAL" : known;
}
