import type { GenService, GenServiceMethods } from "@bufbuild/protobuf/codegenv2";
import {
  type ActiveAlarm,
  type AlarmAction,
  acknowledgement,
  alarmIds,
  checkResults,
  type SeenAlarm,
} from "./alarms.js";
import { Auth, type Login } from "./auth.js";
import { type Api, api } from "./calls.js";
import { ClosedError, InvalidError, ServerError, VariablesError } from "./errors.js";
import type {
  AlarmPriority,
  DownloadEventsOptions,
  EventAuthor,
  EventJournal,
  EventPagesOptions,
  EventsOptions,
  PlantEvent,
  Verified,
} from "./events.js";
import * as events from "./events.js";
import { Following, FollowingAlarms, FollowingEvery } from "./following.js";
import { Theme } from "./generated/cokuyo/v1/account_pb.js";
import {
  AuthService,
  type GetCurrentAccountResponse,
  type LoginWays as WireLoginWays,
  type CurrentScreen as WireScreen,
} from "./generated/cokuyo/v1/auth_service_pb.js";
import { BackupsService } from "./generated/cokuyo/v1/backup_service_pb.js";
import { GraphicsService } from "./generated/cokuyo/v1/graphic_service_pb.js";
import {
  BuiltInRole,
  type FolderAction,
  TenantAction as WireTenantAction,
} from "./generated/cokuyo/v1/role_pb.js";
import type { DownloadOptions, HistoryOptions, HistoryRange, Past } from "./history.js";
import * as history from "./history.js";
import { Alarms } from "./live/alarms.js";
import { Every } from "./live/every.js";
import { anotherAnswer, each, Latest } from "./live/latest.js";
import { type Connection, Live, PATIENCE } from "./live/live.js";
import { MAX_ITEMS, Names } from "./live/names.js";
import { Http, serverUrl } from "./rest.js";
import {
  checkVariable,
  type Data,
  type Reading,
  reading,
  type Stored,
  safe,
  type VariableRef,
  variables,
  writeData,
} from "./values.js";

/** How long the server remembers a write, so that sending it again does nothing. */
const REMEMBERED = 10 * 60_000;

/** The most that the server takes as the interval of a subscription. */
const MAX_INTERVAL = 2 ** 32 - 1;

/** What {@link connect} may be told. */
export interface ConnectOptions {
  /**
   * Called each time that the live connection changes, for a program that shows it
   * or logs it.
   */
  readonly onConnection?: (connection: Connection) => void;
}

/** How long to insist. */
export interface Patience {
  /**
   * How many milliseconds to insist while there is no connection: 10,000 unless it
   * is given.
   */
  readonly giveUpAfter?: number;
}

/** What {@link Client.write} may be told. */
export interface WriteOptions {
  /** When the value was produced. It is the time of the server unless it is given. */
  readonly time?: Date;
  /**
   * How many milliseconds to insist until the server answers: 10,000 unless it is
   * given, and 600,000 at most.
   */
  readonly giveUpAfter?: number;
}

/** What {@link Client.follow} may be told. */
export interface FollowOptions extends Patience {
  /**
   * The shortest time between two values of a variable, in milliseconds: 100 unless
   * it is given.
   */
  readonly interval?: number;
}

/** What {@link Client.followEvery} may be told. */
export interface FollowEveryOptions extends Patience {
  /**
   * Begins with the changes after this batch, instead of those from now on. It is
   * what {@link FollowingEvery.lastSeq} gave before the program was stopped.
   */
  readonly after?: number;
}

/** What {@link Client.followAlarms} may be told. */
export interface FollowAlarmsOptions extends Patience {
  /** Only alarms with this priority or a higher one. */
  readonly minPriority?: AlarmPriority;
  /** Also those that are shelved or out of service. */
  readonly withHidden?: boolean;
}

/** What {@link Client.acknowledge} may be told. */
export interface AcknowledgeOptions extends Patience {
  /** What to add, for the others to read. */
  readonly comment?: string;
}

/** What {@link Client.shelve} is told. */
export interface ShelveOptions extends Patience {
  /** How many milliseconds they are hidden. */
  readonly duration: number;
  readonly reason: string;
}

/** What {@link Client.takeOutOfService} is told. */
export interface OutOfServiceOptions extends Patience {
  readonly reason: string;
}

/** Who is logged in. */
export interface Account {
  readonly id: number;
  readonly name: string;
  /** The name of its tenant. */
  readonly tenantName: string;
  /** Whether the password must be changed before anything else. */
  readonly mustChangePassword: boolean;
  /**
   * Whether a second factor must be added before anything else, with the calls of
   * `AuthService`, in `cokuyo/api`.
   */
  readonly mustAddSecondFactor: boolean;
  /** What a person logs in with. `undefined` for a program. */
  readonly email: string | undefined;
  readonly roles: readonly AccountRole[];
  /**
   * What its roles allow on the tenant as a whole, for a program that hides the rest. The
   * server checks every request anyway.
   */
  readonly actions: readonly TenantAction[];
  /** What its roles allow in some folder at least. What a folder allows comes with it. */
  readonly folderActions: readonly FolderAction[];
  /** How a person logs in. `undefined` for a program. */
  readonly loginWays: LoginWays | undefined;
  /** How a person wants to see Cokuyo. */
  readonly preferences: Preferences;
  /** The fewest characters that a new password needs. */
  readonly passwordLength: number;
  /** The control room screen where it is. `undefined` anywhere else. */
  readonly screen: CurrentScreen | undefined;
}

/**
 * A browser that an administrator registered as a control room screen. It shows the plant
 * without anybody logged in, and the operators take it with their PIN.
 */
export interface CurrentScreen {
  readonly id: number;
  readonly name: string;
  /**
   * When the operator who took it leaves it, unless they go on. `undefined` when nobody took
   * it, and then the account is that of the screen, which only views.
   */
  readonly endsAt: Date | undefined;
}

/** How a person proves who they are. */
export interface LoginWays {
  readonly hasPassword: boolean;
  /** Whether the password also needs a code of their authenticator app. */
  readonly hasSecondFactor: boolean;
  /** Whether they have a PIN, with which they take the control room screens. */
  readonly hasPin: boolean;
  /** How many of the codes for when they lose the app were not used. */
  readonly recoveryCodesLeft: number;
  /** Their accounts of other providers, such as Google. */
  readonly providers: readonly LinkedProvider[];
}

/** An account of a provider with which a person logs in. */
export interface LinkedProvider {
  /** The id of the provider. */
  readonly id: number;
  /** The email that it has there, which may be another. `undefined` when it gave none. */
  readonly email: string | undefined;
}

/**
 * A role of an account: one of Cokuyo, such as `"TENANT_ADMINISTRATOR"`, or the name of one
 * that an administrator created.
 */
export type AccountRole = { readonly builtIn: string } | { readonly name: string };

/**
 * Something that a role may allow on the tenant as a whole: to change the views, the
 * accounts and their roles, the gateways of the plants, or the settings of the tenant, and to
 * read the audit trail.
 */
export type TenantAction = "views" | "accounts" | "gateways" | "tenant" | "audit";

/**
 * How a person wants to see Cokuyo, in any browser where they log in. What is left out is
 * that of the browser.
 */
export interface Preferences {
  /** Such as `"es"` or `"es-MX"`. */
  readonly language?: string;
  readonly theme?: "light" | "dark";
}

/**
 * Logs in at a server.
 *
 * In a browser, only the pages of the server itself can do it, so its address is
 * `location.origin`.
 *
 * @param address Such as `"https://planta-norte"` or `"planta-norte:8443"`.
 * @throws {CokuyoError} When the server cannot be reached or refuses the login.
 */
export async function connect(address: string, login: Login, options: ConnectOptions = {}): Promise<Client> {
  const auth = await Auth.logIn(new Http(serverUrl(address)), login);
  return new Client(auth, options);
}

/**
 * What a server does for whoever is not logged in, such as what the page to log in needs:
 *
 * ```js
 * import { AuthService } from "cokuyo/api";
 *
 * const { providers } = await apiWithoutLogin(location.origin, AuthService).getLoginOptions({});
 * ```
 *
 * Every other call is refused. In a browser, those that log somebody in leave the session in
 * its cookie, and {@link connect} goes on with `"session"`.
 *
 * @throws {InvalidError} When the address is not one.
 */
export function apiWithoutLogin<Methods extends GenServiceMethods>(
  address: string,
  service: GenService<Methods>,
): Api<GenService<Methods>> {
  const http = new Http(serverUrl(address));
  return api(async (rpc, request) => (await http.send(rpc, request)).answer, service);
}

/** An account at work in a server. It comes from {@link connect}. */
export class Client {
  readonly #auth: Auth;
  readonly #live: Live;

  /** @internal */
  constructor(auth: Auth, options: ConnectOptions) {
    this.#auth = auth;
    this.#live = new Live(auth, options.onConnection);
  }

  /**
   * Reads what a variable has now, or several, once.
   *
   * @throws {VariablesError} When some of them cannot be read. It says which.
   * @throws {CokuyoError} When they could not be asked for.
   */
  read(variable: VariableRef, options?: Patience): Promise<Reading>;
  read(variables: Iterable<VariableRef>, options?: Patience): Promise<Reading[]>;
  async read(
    named: VariableRef | Iterable<VariableRef>,
    { giveUpAfter = PATIENCE }: Patience = {},
  ): Promise<Reading | Reading[]> {
    checkWait("giveUpAfter", giveUpAfter);
    const all = variables(named);
    const readings: Reading[] = [];
    const refused: [position: number, error: ServerError][] = [];
    for (let position = 0; position < all.length; ) {
      const names = new Names();
      for (; position < all.length && !names.isFull; position += 1) {
        names.add(position, all[position] as VariableRef);
      }
      const { ids, paths } = names;
      const answer = await this.#live.ask({ case: "readValues", value: { ids, paths } }, false, giveUpAfter);
      if (answer.case !== "readValues") {
        throw anotherAnswer();
      }
      for (const [position, result] of each(names.positions, answer.value.variables)) {
        if (result instanceof ServerError) {
          refused.push([position, result]);
        } else {
          readings[position] = reading(all[position] as VariableRef, result);
        }
      }
    }
    if (refused.length > 0) {
      refused.sort(([one], [other]) => one - other);
      throw new VariablesError(refused.map(([position, error]) => [all[position] as VariableRef, error]));
    }
    return typeof named === "object" ? readings : (readings[0] as Reading);
  }

  /**
   * Writes a value to a variable, and waits until it is stored.
   *
   * If the connection is lost before the answer, the same write is sent again for a
   * while, and never done twice. A write that the server refused is not sent again:
   * another one may have followed it, and the old value would win.
   *
   * @throws {WriteUnknownError} When no answer came in time, so it may be done or not.
   * @throws {CokuyoError} When it was not done.
   */
  write(variable: VariableRef, value: Data, options?: WriteOptions): Promise<Stored> {
    return this.writeAll([[variable, value]], options);
  }

  /**
   * Writes several values at once: all of them, or none. It is as
   * {@link Client.write}, with a `Map` or with pairs of a variable and its value.
   */
  async writeAll(
    values: Iterable<readonly [variable: VariableRef, value: Data]>,
    { time, giveUpAfter = PATIENCE }: WriteOptions = {},
  ): Promise<Stored> {
    checkWait("giveUpAfter", giveUpAfter);
    if (giveUpAfter > REMEMBERED) {
      throw new InvalidError(
        "a write can be insisted on for 10 minutes at most, which is how long the server remembers it",
      );
    }
    if (time && Number.isNaN(time.getTime())) {
      throw new InvalidError("the time of the value is not valid");
    }
    const sourceTimeUs = time && { sourceTimeUs: BigInt(time.getTime()) * 1000n };
    const writeId = crypto.getRandomValues(new BigUint64Array(1))[0] as bigint;
    const all = Array.from(values, ([name, data]) => {
      const variable =
        typeof checkVariable(name) === "number"
          ? ({ case: "id", value: BigInt(name) } as const)
          : ({ case: "path", value: String(name) } as const);
      return { variable: { variable }, data: { data: writeData(data) }, ...sourceTimeUs };
    });
    const answer = await this.#live.ask(
      { case: "writeValues", value: { writeId, values: all } },
      true,
      giveUpAfter,
    );
    if (answer.case !== "writeValues") {
      throw anotherAnswer();
    }
    return { seq: safe(answer.value.seq), writeId };
  }

  /**
   * Follows the last value of some variables, as screens need. The first news are
   * what each one has now.
   *
   * It never falls behind: when a variable changes several times before the program
   * takes it, only the last value is given.
   *
   * @throws {VariablesError} When some of them cannot be followed. It says which.
   * @throws {CokuyoError} When it could not begin.
   */
  async follow(
    named: VariableRef | Iterable<VariableRef>,
    { interval, giveUpAfter = PATIENCE }: FollowOptions = {},
  ): Promise<Following> {
    checkWait("giveUpAfter", giveUpAfter);
    if (interval !== undefined) {
      checkWait("interval", interval);
    }
    const rounded = interval === undefined ? undefined : Math.min(Math.round(interval), MAX_INTERVAL);
    const latest = new Latest(some(named), rounded);
    const { stop } = await this.#live.follow(latest, giveUpAfter);
    return new Following(latest.feed, stop);
  }

  /**
   * Follows every change of some variables, 10,000 at most, as programs that count or
   * copy need.
   *
   * The changes are given in order and already stored. After losing the connection,
   * it goes on where it was. A program that is slow for a while misses nothing
   * either: the server keeps the changes.
   *
   * @throws {VariablesError} When some of them cannot be followed. It says which.
   * @throws {CokuyoError} When it could not begin. It is a {@link ServerError} with
   * `"OUT_OF_RANGE"` when the server never had the batch to go on after, as when an
   * older copy of it was restored.
   */
  async followEvery(
    named: VariableRef | Iterable<VariableRef>,
    { after, giveUpAfter = PATIENCE }: FollowEveryOptions = {},
  ): Promise<FollowingEvery> {
    checkWait("giveUpAfter", giveUpAfter);
    if (after !== undefined && !(Number.isSafeInteger(after) && after >= 0)) {
      throw new InvalidError(`after is the number of a batch, not ${after}`);
    }
    const names = some(named);
    // Two subscriptions would give the batches out of order.
    if (names.length > MAX_ITEMS) {
      throw new InvalidError(`every change of at most ${MAX_ITEMS} variables can be followed at once`);
    }
    const every = new Every(names, after);
    const { resume, stop } = await this.#live.follow(every, giveUpAfter);
    every.resume = resume;
    return new FollowingEvery(every, stop);
  }

  /**
   * Follows the alarms of a folder and of everything in it that are not normal: those of
   * the whole plant unless a folder is given, by its path or by its id.
   *
   * ```js
   * const alarms = await plant.followAlarms("/north");
   * for await (const { changed, isCurrent } of alarms) {
   *   show(alarms.list, isCurrent);
   * }
   * ```
   *
   * @throws {CokuyoError} When it could not begin.
   */
  async followAlarms(
    folder: string | number = "/",
    { minPriority, withHidden = false, giveUpAfter = PATIENCE }: FollowAlarmsOptions = {},
  ): Promise<FollowingAlarms> {
    checkWait("giveUpAfter", giveUpAfter);
    const named =
      typeof checkVariable(folder) === "number"
        ? ({ case: "id", value: BigInt(folder) } as const)
        : ({ case: "path", value: String(folder) } as const);
    const alarms = new Alarms({
      folder: { folder: named },
      includeHidden: withHidden,
      ...(minPriority === undefined ? {} : { minPriority: events.priorityNamed(minPriority) }),
    });
    const { stop } = await this.#live.follow(alarms, giveUpAfter);
    return new FollowingAlarms(alarms, stop);
  }

  /**
   * Says that somebody has seen some alarms, 10,000 at most, and takes care of them. It
   * needs the permission `Acknowledge`.
   *
   * It is of the activation that they saw. If an alarm became active again after that, it
   * is refused with `"CONFLICT"`. One that somebody else acknowledged is not an error.
   *
   * As the other things that are done with alarms, it is asked again for a while when the
   * connection is lost before the answer: doing it twice changes nothing.
   *
   * @throws {AlarmsError} When some were refused. It says which. The rest is done.
   * @throws {CokuyoError} When it was not done.
   */
  async acknowledge(
    alarms: ActiveAlarm | SeenAlarm | Iterable<ActiveAlarm | SeenAlarm>,
    { comment, giveUpAfter }: AcknowledgeOptions = {},
  ): Promise<void> {
    await this.#act(acknowledgement(alarms, comment), giveUpAfter);
  }

  /**
   * Hides some alarms for a while, and says why. They are still watched, but notify
   * nobody. It needs the permission `Shelve`. The rest is as in {@link acknowledge}.
   */
  async shelve(
    alarms: number | ActiveAlarm | Iterable<number | ActiveAlarm>,
    { duration, reason, giveUpAfter }: ShelveOptions,
  ): Promise<void> {
    checkWait("duration", duration);
    const ids = alarmIds(alarms);
    const durationMs = BigInt(Math.min(Math.round(duration), Number.MAX_SAFE_INTEGER));
    const value = { alarms: ids.map(BigInt), durationMs, reason };
    await this.#act({ ids, action: { case: "shelve", value } }, giveUpAfter);
  }

  /** Shows some alarms that were shelved before their time, as {@link shelve}. */
  async unshelve(
    alarms: number | ActiveAlarm | Iterable<number | ActiveAlarm>,
    { giveUpAfter }: Patience = {},
  ): Promise<void> {
    const ids = alarmIds(alarms);
    const value = { alarms: ids.map(BigInt) };
    await this.#act({ ids, action: { case: "unshelve", value } }, giveUpAfter);
  }

  /**
   * Turns some alarms off until somebody puts them back in service, such as while a
   * machine is repaired. It needs the permission `EditAlarms`. The rest is as in
   * {@link acknowledge}.
   */
  async takeOutOfService(
    alarms: number | ActiveAlarm | Iterable<number | ActiveAlarm>,
    { reason, giveUpAfter }: OutOfServiceOptions,
  ): Promise<void> {
    const ids = alarmIds(alarms);
    const value = { alarms: ids.map(BigInt), reason };
    await this.#act({ ids, action: { case: "takeOutOfService", value } }, giveUpAfter);
  }

  /** Turns some alarms on again, as {@link takeOutOfService}. */
  async putBackInService(
    alarms: number | ActiveAlarm | Iterable<number | ActiveAlarm>,
    { giveUpAfter }: Patience = {},
  ): Promise<void> {
    const ids = alarmIds(alarms);
    const value = { alarms: ids.map(BigInt) };
    await this.#act({ ids, action: { case: "putBackInService", value } }, giveUpAfter);
  }

  async #act({ action, ids }: AlarmAction, giveUpAfter = PATIENCE): Promise<void> {
    checkWait("giveUpAfter", giveUpAfter);
    if (ids.length === 0) {
      return;
    }
    const answer = await this.#live.ask({ case: "actOnAlarms", value: { action } }, true, giveUpAfter);
    if (answer.case !== "actOnAlarms") {
      throw anotherAnswer();
    }
    checkResults(ids, answer.value);
  }

  /**
   * Gives what some variables had in the past, 100 at most: what a chart needs, which
   * is each value of the variables that have few, and intervals of the others. With
   * `every`, it gives intervals of that length.
   *
   * ```js
   * const { series } = await plant.history("/north/pump1/speed", { from: "2026-12-01", every: "1d" });
   * for (const day of series[0].intervals) {
   *   console.log(day.start, day.average, day.max);
   * }
   * ```
   *
   * @throws {CokuyoError} When it could not be read. If one of them may not be viewed,
   * none is given.
   */
  async history(named: VariableRef | Iterable<VariableRef>, options: HistoryOptions): Promise<Past> {
    this.#checkOpen();
    return history.read(this.#auth, named, options);
  }

  /**
   * Gives every value that some variables had, page by page, to go through them with
   * `for await`. They come by days of UTC, and in each day by variables, so those of
   * one variable are always in order.
   */
  historyValues(
    named: VariableRef | Iterable<VariableRef>,
    range: HistoryRange,
  ): AsyncGenerator<Past, void, undefined> {
    this.#checkOpen();
    return history.pages(this.#auth, named, range);
  }

  /**
   * Downloads every value that some variables had, or their intervals, as one file of
   * any size. It leaves an entry in the audit trail.
   *
   * When it is cut, reading it fails, so a part is never taken for the whole. To have
   * all of it in memory, as a page that saves it: `await new Response(file).blob()`.
   *
   * @throws {CokuyoError} When it did not begin.
   */
  async downloadHistory(
    named: VariableRef | Iterable<VariableRef>,
    options: DownloadOptions,
  ): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    this.#checkOpen();
    return history.download(this.#auth, named, options);
  }

  /**
   * Searches what happened in the plant: alarms, the state of the server and its
   * integrations, and the audit trail, which says who did what. The newest come first.
   *
   * ```js
   * for (const event of await plant.events({ kinds: ["write"], path: "/north" })) {
   *   console.log(event.time, event.author.name, event.path, event.after);
   * }
   * ```
   *
   * @throws {CokuyoError} When they could not be read.
   */
  async events(options: EventsOptions = {}): Promise<PlantEvent[]> {
    this.#checkOpen();
    return events.read(this.#auth, options);
  }

  /**
   * Gives every event that matches, page by page, to go through them with `for await`. A
   * page may have none and not be the last.
   */
  eventPages(options: EventPagesOptions = {}): AsyncGenerator<readonly PlantEvent[], void, undefined> {
    this.#checkOpen();
    return events.pages(this.#auth, options);
  }

  /**
   * Downloads every event that matches as one file of any size, the oldest first. It
   * leaves an entry in the audit trail. When it is cut, reading it fails, as with
   * {@link downloadHistory}.
   *
   * @throws {CokuyoError} When it did not begin.
   */
  async downloadEvents(
    options: DownloadEventsOptions = {},
  ): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    this.#checkOpen();
    return events.download(this.#auth, options);
  }

  /**
   * The accounts and the integrations whose events can be looked for, by their name, with
   * only their kind, their id and their name. It needs the permission `Audit`.
   *
   * @throws {CokuyoError} When they could not be read.
   */
  async eventAuthors(): Promise<EventAuthor[]> {
    this.#checkOpen();
    return events.authors(this.#auth);
  }

  /**
   * Checks that nobody changed or took out an entry of a journal of events, such as the
   * audit trail.
   *
   * Each entry has the hash of the one before, so a change breaks the chain. Whoever can
   * write on the disk of the server could make the whole chain again: that is found only
   * with a `last` that was kept somewhere else, given here as `since`.
   *
   * @throws {CokuyoError} When it could not be checked.
   */
  async verifyEvents(journal: EventJournal = "audit", since = ""): Promise<Verified> {
    this.#checkOpen();
    return events.verify(this.#auth, journal, since);
  }

  /**
   * The file of an image or a symbol of the tenant, by its id, as the server keeps it. The
   * rest of what can be done with them is in `GraphicsService`, of `cokuyo/api`.
   *
   * A page of the same server can also show an image with its address,
   * `/api/v1/graphics/{id}/file`, when its person is logged in with a cookie.
   *
   * @throws {CokuyoError} When it could not be read.
   */
  async graphicFile(id: bigint): Promise<Uint8Array<ArrayBuffer>> {
    this.#checkOpen();
    const file = await this.#auth.download(GraphicsService.method.getGraphicFile, { id });
    return new Uint8Array(await new Response(file).arrayBuffer());
  }

  /**
   * Takes away the whole tenant in one file of any size: its variables, their history, its
   * views, integrations, accounts and events. Nobody can open it without `password`, which
   * has 12 characters or more. It needs the permissions `Tenant` and `Accounts`. When it is
   * cut, reading it fails, as with {@link downloadHistory}.
   *
   * @throws {CokuyoError} When it did not begin.
   */
  async exportTenant(password: string): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    this.#checkOpen();
    return this.#auth.download(BackupsService.method.exportTenant, { password });
  }

  /**
   * The calls of a service of `cokuyo/api`, which has the rest of what a server does: the
   * tree of variables, users, roles, integrations, plant gateways and settings.
   *
   * Each one is sent once. If the connection fails, what was asked may be done or not.
   * What gives a file is in {@link downloadHistory}, {@link downloadEvents},
   * {@link graphicFile} and {@link exportTenant}.
   */
  api<Methods extends GenServiceMethods>(service: GenService<Methods>): Api<GenService<Methods>> {
    return api(async (rpc, request) => {
      this.#checkOpen();
      return this.#auth.ask(rpc, request);
    }, service);
  }

  /** How the live connection is, which programs show. They do not need it to work. */
  get connection(): Connection {
    return this.#live.connection;
  }

  /** Who is logged in. */
  async account(): Promise<Account> {
    this.#checkOpen();
    return readAccount(await this.#auth.account());
  }

  /**
   * Changes how the person who is logged in wants to see Cokuyo. What is left out is
   * that of the browser from now on.
   */
  async changePreferences({ language, theme }: Preferences): Promise<void> {
    this.#checkOpen();
    const preferences = {
      ...(language === undefined ? {} : { language }),
      theme: theme === undefined ? Theme.UNSPECIFIED : writeTheme(theme),
    };
    await this.#auth.ask(AuthService.method.changePreferences, { preferences });
  }

  /**
   * Changes the password of the person who is logged in. All their other sessions
   * end, and this one goes on.
   */
  async changePassword(oldPassword: string, password: string): Promise<void> {
    this.#checkOpen();
    await this.#auth.changePassword(oldPassword, password);
  }

  /**
   * Ends the session at the server, and closes the client.
   *
   * @throws {CokuyoError} When the server could not be told. The client goes on open.
   */
  async logOut(): Promise<void> {
    this.#checkOpen();
    await this.#auth.logOut();
    this.close();
  }

  /**
   * Closes the connection, and all that is followed. The session does not end. Until
   * then, a connection that is open keeps a program of Node.js running.
   */
  close(): void {
    this.#live.close();
  }

  #checkOpen(): void {
    if (this.#live.isClosed) {
      throw new ClosedError();
    }
  }
}

const TENANT_ACTIONS: ReadonlyMap<WireTenantAction, TenantAction> = new Map([
  [WireTenantAction.VIEWS, "views"],
  [WireTenantAction.ACCOUNTS, "accounts"],
  [WireTenantAction.GATEWAYS, "gateways"],
  [WireTenantAction.TENANT, "tenant"],
  [WireTenantAction.AUDIT, "audit"],
]);

function readAccount(wire: GetCurrentAccountResponse): Account {
  const { account, name, tenantName, mustChangePassword, email, passwordLength } = wire;
  const { language, theme } = wire.preferences ?? {};
  const roles = wire.roles.flatMap(({ role }): AccountRole[] => {
    switch (role.case) {
      case "builtIn":
        return [{ builtIn: BuiltInRole[role.value] ?? String(role.value) }];
      case "custom":
        return [{ name: role.value }];
      default:
        return [];
    }
  });
  return {
    id: safe(account),
    name,
    tenantName,
    mustChangePassword,
    mustAddSecondFactor: wire.mustAddSecondFactor,
    email,
    roles,
    actions: (wire.permissions?.tenant ?? []).flatMap((action) => TENANT_ACTIONS.get(action) ?? []),
    folderActions: [...new Set((wire.permissions?.rules ?? []).flatMap(({ actions }) => actions))],
    loginWays: wire.loginWays && readLoginWays(wire.loginWays),
    preferences: {
      ...(language === undefined ? {} : { language }),
      ...(theme === Theme.LIGHT ? { theme: "light" } : {}),
      ...(theme === Theme.DARK ? { theme: "dark" } : {}),
    },
    passwordLength,
    screen: wire.screen && readScreen(wire.screen),
  };
}

function readScreen({ id, name, endsUs }: WireScreen): CurrentScreen {
  const endsAt = endsUs === undefined ? undefined : new Date(Number(endsUs / 1000n));
  return { id: safe(id), name, endsAt };
}

function readLoginWays(ways: WireLoginWays): LoginWays {
  const { hasPassword, hasSecondFactor, hasPin, recoveryCodesLeft } = ways;
  const providers = ways.providers.map(({ id, email }) => ({ id: safe(id), email: email || undefined }));
  return { hasPassword, hasSecondFactor, hasPin, recoveryCodesLeft, providers };
}

function writeTheme(theme: "light" | "dark"): Theme {
  const known = { light: Theme.LIGHT, dark: Theme.DARK }[theme];
  if (known === undefined) {
    throw new InvalidError(`a theme is "light" or "dark", not ${JSON.stringify(theme)}`);
  }
  return known;
}

/** Following nothing would wait for ever. */
function some(named: VariableRef | Iterable<VariableRef>): VariableRef[] {
  const names = variables(named);
  if (names.length === 0) {
    throw new InvalidError("there is nothing to follow");
  }
  return names;
}

function checkWait(name: string, milliseconds: number): void {
  if (!(typeof milliseconds === "number" && milliseconds >= 0)) {
    throw new InvalidError(`${name} is a number of milliseconds, not ${milliseconds}`);
  }
}
