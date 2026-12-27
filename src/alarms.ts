import type { MessageInitShape } from "@bufbuild/protobuf";
import { AlarmsError, InvalidError, NotUnderstoodError, ServerError } from "./errors.js";
import { type AlarmPriority, type EventAuthor, eventAuthor, priorityName } from "./events.js";
import type {
  ActOnAlarmsRequestSchema,
  ActOnAlarmsResponse,
  ActiveAlarm as WireAlarm,
} from "./generated/lirays/v1/active_alarms_pb.js";
import type { AutomaticMessage } from "./generated/lirays/v1/alarm_pb.js";
import type { FolderAction } from "./generated/lirays/v1/role_pb.js";
import { date } from "./history.js";
import { MAX_ITEMS } from "./live/names.js";
import { readValue, safe, type Value } from "./values.js";

/**
 * An alarm that is not normal: it is active, or it returned to normal and nobody has
 * acknowledged it, or it is shelved or out of service.
 */
export interface ActiveAlarm {
  /** Its id, which never changes. */
  readonly id: number;
  /** The id of its variable. */
  readonly variable: number;
  /** The path of its variable. */
  readonly path: string;
  /** How soon somebody must act. `undefined` when this version does not know it. */
  readonly priority: AlarmPriority | undefined;
  /** What operators read. */
  readonly message: string;
  /**
   * What `message` says, when the server built it, for a program that writes it in another
   * language. `undefined` when somebody wrote it.
   */
  readonly automatic: AutomaticMessage | undefined;
  /** What the operator should do. */
  readonly response: string | undefined;
  /**
   * The last time that it became active. `undefined` when it is here only because it is
   * shelved or out of service.
   */
  readonly activation: AlarmActivation | undefined;
  /** Why it is hidden for a while. */
  readonly shelved: AlarmShelving | undefined;
  /** Why it is turned off. */
  readonly outOfService: AlarmOutOfService | undefined;
  /**
   * What the account may do with it, with the `FolderAction` of `lirays/api`: `ACKNOWLEDGE`,
   * `SHELVE`, or `EDIT_ALARMS` to take it out of service.
   */
  readonly actions: readonly FolderAction[];
}

/** One time that an alarm became active. */
export interface AlarmActivation {
  /** Its number. It says which one somebody saw when they acknowledge it. */
  readonly seq: number;
  /** The value that caused it, with its time. */
  readonly value: Value | undefined;
  /** Whether it is over. */
  readonly isOver: boolean;
  /** The value it returned to normal with. */
  readonly returned: Value | undefined;
  /** Who has seen it. `undefined` when nobody has. */
  readonly acknowledged: AlarmAcknowledgement | undefined;
}

/** Who acknowledged an activation. */
export interface AlarmAcknowledgement {
  readonly by: EventAuthor;
  /** What they wrote. */
  readonly comment: string | undefined;
}

/** An alarm that somebody hid for a while. */
export interface AlarmShelving {
  readonly by: EventAuthor;
  /** When it comes back by itself. */
  readonly until: Date;
  readonly reason: string;
}

/** An alarm that somebody turned off. */
export interface AlarmOutOfService {
  readonly by: EventAuthor;
  readonly reason: string;
}

/** An alarm as somebody saw it, to acknowledge it without its {@link ActiveAlarm}. */
export interface SeenAlarm {
  readonly id: number;
  /** The number of the activation: {@link AlarmActivation.seq}. */
  readonly seq: number;
}

/** What `Client.followAlarms` gives. */
export interface AlarmNews {
  /**
   * How each alarm that changed is now, the most urgent first. The first news have the
   * whole list, also when it is empty.
   */
  readonly changed: readonly ActiveAlarm[];
  /**
   * Those that left the list, as they were: they are normal now, or somebody shelved
   * them or took them out of service, or they are no longer in the folder.
   */
  readonly gone: readonly ActiveAlarm[];
  /**
   * Whether the list is kept up to date. It is not while there is no connection, which
   * is told once. When the connection is back, the news have what changed meanwhile.
   */
  readonly isCurrent: boolean;
}

export function readAlarm(wire: WireAlarm): ActiveAlarm {
  const { activation, shelved, outOfService } = wire;
  const acknowledged = activation?.acknowledged;
  return {
    id: safe(wire.alarm),
    variable: safe(wire.variable),
    path: wire.path,
    priority: priorityName(wire.priority),
    message: wire.message,
    automatic: wire.automatic,
    response: wire.response || undefined,
    activation: activation && {
      seq: safe(activation.seq),
      value: readValue(activation.value),
      isOver: activation.returned !== undefined,
      returned: readValue(activation.returned),
      acknowledged: acknowledged && {
        by: eventAuthor(acknowledged.by),
        comment: acknowledged.comment || undefined,
      },
    },
    shelved: shelved && {
      by: eventAuthor(shelved.by),
      until: date(shelved.untilUs),
      reason: shelved.reason,
    },
    outOfService: outOfService && { by: eventAuthor(outOfService.by), reason: outOfService.reason },
    actions: wire.actions,
  };
}

const PRIORITIES: readonly (AlarmPriority | undefined)[] = ["critical", "high", "medium", "low"];

/**
 * The order in which operators need them: first those that nobody has acknowledged, then
 * the most urgent ones, and then the newest.
 */
export function inOrder(alarms: Iterable<ActiveAlarm>): ActiveAlarm[] {
  const isSeen = ({ activation }: ActiveAlarm) => (activation && !activation.acknowledged ? 0 : 1);
  const urgency = ({ priority }: ActiveAlarm) => (PRIORITIES.indexOf(priority) + 5) % 5;
  const seq = ({ activation }: ActiveAlarm) => activation?.seq ?? 0;
  return [...alarms].sort(
    (one, other) =>
      isSeen(one) - isSeen(other) ||
      urgency(one) - urgency(other) ||
      seq(other) - seq(one) ||
      one.id - other.id,
  );
}

/** What is asked of some alarms, and which ones, in the order of the answer. */
export interface AlarmAction {
  readonly action: MessageInitShape<typeof ActOnAlarmsRequestSchema>["action"] & {};
  readonly ids: readonly number[];
}

function several<T>(named: T | Iterable<T>): T[] {
  const isMany = typeof named === "object" && named !== null && Symbol.iterator in named;
  const all = isMany ? [...named] : [named as T];
  if (all.length > MAX_ITEMS) {
    throw new InvalidError(`something can be asked of ${MAX_ITEMS} alarms at once at most`);
  }
  return all;
}

function checkId(id: unknown): number {
  if (!(Number.isSafeInteger(id) && (id as number) >= 0)) {
    throw new InvalidError("an alarm is named by its id, or is one of those that are followed");
  }
  return id as number;
}

/** The ids of the alarms that a program names. */
export function alarmIds(named: number | ActiveAlarm | Iterable<number | ActiveAlarm>): number[] {
  return several<number | ActiveAlarm>(named).map((one) => checkId(typeof one === "object" ? one?.id : one));
}

export function acknowledgement(
  named: ActiveAlarm | SeenAlarm | Iterable<ActiveAlarm | SeenAlarm>,
  comment: string | undefined,
): AlarmAction {
  const seen = several<ActiveAlarm | SeenAlarm>(named).map((one) => ({
    id: checkId(one?.id),
    seq: checkId("seq" in one ? one.seq : (one.activation?.seq ?? 0)),
  }));
  const alarms = seen.map(({ id, seq }) => ({ alarm: BigInt(id), seq: BigInt(seq) }));
  const value = { alarms, ...(comment === undefined ? {} : { comment }) };
  return { action: { case: "acknowledge", value }, ids: seen.map(({ id }) => id) };
}

/** Fails when some were refused. */
export function checkResults(ids: readonly number[], { results }: ActOnAlarmsResponse): void {
  if (results.length !== ids.length) {
    throw new NotUnderstoodError("some alarms have no answer");
  }
  const refused = results.flatMap(({ error }, position): [number, ServerError][] =>
    error ? [[ids[position] as number, new ServerError(error)]] : [],
  );
  if (refused.length > 0) {
    throw new AlarmsError(refused);
  }
}
