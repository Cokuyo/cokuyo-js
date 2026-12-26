import { equals, type MessageInitShape } from "@bufbuild/protobuf";
import { type ActiveAlarm, type AlarmNews, inOrder, readAlarm } from "../alarms.js";
import { type CokuyoError, NothingLeftError } from "../errors.js";
import {
  ActiveAlarmSchema,
  type SubscribeAlarmsRequestSchema,
  type ActiveAlarm as WireAlarm,
} from "../generated/cokuyo/v1/active_alarms_pb.js";
import type { ServerMessage } from "../generated/cokuyo/v1/live_pb.js";
import { safe } from "../values.js";
import { Feed } from "./feed.js";
import { anotherAnswer } from "./latest.js";
import type { Answer, Body, Follows } from "./live.js";

/** An alarm, as it arrived and as the program has it. */
interface Entry {
  readonly wire: WireAlarm;
  readonly alarm: ActiveAlarm;
}

/** Following the alarms of a folder. */
export class Alarms implements Follows {
  readonly feed = new Feed(() => this.#take());
  readonly isFull = false;
  readonly #request: MessageInitShape<typeof SubscribeAlarmsRequestSchema>;
  /** The list, as the program knows it. */
  readonly #list = new Map<number, Entry>();
  #isKnownCurrent = false;
  /** How each alarm that changed is now, or `undefined` when it left the list. */
  readonly #changed = new Map<number, Entry | undefined>();
  #isCurrent = false;
  /** The ids of those that the server has on the list. */
  readonly #there = new Set<number>();
  /** The parts of an update that is not whole yet. */
  #arriving: WireAlarm[] = [];
  /** Whether what arrives is the whole list, as on a new connection. */
  #isFirst = true;
  #longestShelving = 0;

  constructor(request: MessageInitShape<typeof SubscribeAlarmsRequestSchema>) {
    this.#request = request;
  }

  get list(): ActiveAlarm[] {
    return inOrder(Array.from(this.#list.values(), ({ alarm }) => alarm));
  }

  /** Whether the list was up to date when the program took the last news. */
  get isCurrent(): boolean {
    return this.#isKnownCurrent;
  }

  /** The longest that an alarm can be shelved for, in milliseconds. */
  get longestShelving(): number {
    return this.#longestShelving;
  }

  #take(): AlarmNews | undefined {
    const changed: ActiveAlarm[] = [];
    const gone: ActiveAlarm[] = [];
    for (const [id, now] of this.#changed) {
      const before = this.#list.get(id);
      if (!now) {
        this.#list.delete(id);
        gone.push(...(before ? [before.alarm] : []));
      } else if (!before || !equals(ActiveAlarmSchema, before.wire, now.wire)) {
        this.#list.set(id, now);
        changed.push(now.alarm);
      }
    }
    this.#changed.clear();
    const isCurrent = this.#isCurrent;
    if (changed.length === 0 && gone.length === 0 && isCurrent === this.#isKnownCurrent) {
      return undefined;
    }
    this.#isKnownCurrent = isCurrent;
    return { changed: inOrder(changed), gone: inOrder(gone), isCurrent };
  }

  subscribe(subscription: number): Body {
    this.#isFirst = true;
    this.#arriving = [];
    return { case: "subscribeAlarms", value: { ...this.#request, subscription } };
  }

  answered(answer: Answer): undefined {
    if (answer.case !== "subscribeAlarms") {
      throw anotherAnswer();
    }
    this.#longestShelving = safe(answer.value.longestShelvingMs);
  }

  receive(message: ServerMessage["message"]): void {
    if (message.case !== "alarmUpdate") {
      return;
    }
    const { changed, removed, more, folderRemoved } = message.value;
    this.#arriving.push(...changed);
    for (const id of removed) {
      this.#leave(Number(id));
    }
    if (more) {
      return;
    }
    const arrived = this.#arriving.map((wire): Entry => ({ wire, alarm: readAlarm(wire) }));
    this.#arriving = [];
    if (this.#isFirst || folderRemoved) {
      const here = new Set(folderRemoved ? [] : arrived.map(({ alarm }) => alarm.id));
      for (const id of [...this.#there].filter((id) => !here.has(id))) {
        this.#leave(id);
      }
    }
    this.#isFirst = false;
    for (const entry of folderRemoved ? [] : arrived) {
      this.#there.add(entry.alarm.id);
      this.#changed.set(entry.alarm.id, entry);
    }
    this.#isCurrent = true;
    this.feed.changed();
    if (folderRemoved) {
      this.feed.fail(new NothingLeftError());
    }
  }

  #leave(id: number): void {
    this.#there.delete(id);
    this.#changed.set(id, undefined);
  }

  lost(): void {
    this.#isCurrent = false;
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
