import { Auth, isBrowser } from "./auth.js";
import { checkWait, microseconds, some } from "./checks.js";
import {
  Client,
  type ConnectOptions,
  type FollowEveryOptions,
  type FollowOptions,
  type Patience,
} from "./client.js";
import { Command, type CommandNews } from "./commands.js";
import { ClosedError, InvalidError, ServerError, VariablesError } from "./errors.js";
import { Following, type FollowingEvery } from "./following.js";
import { ErrorCode } from "./generated/cokuyo/v1/error_pb.js";
import { type Arrived, Commands } from "./live/commands.js";
import { type Connection, Live, PATIENCE } from "./live/live.js";
import { MAX_ITEMS } from "./live/names.js";
import { Publisher, type Reading as Said } from "./live/publisher.js";
import { Http, serverUrl } from "./rest.js";
import {
  type Data,
  type Quality,
  type Reading,
  type Reason,
  type VariableRef,
  variables,
  writeData,
  writeQuality,
} from "./values.js";

/** What {@link connectDriver} is told. */
export interface DriverOptions extends ConnectOptions {
  /** The token that creating the External driver gave. */
  readonly token: string;
}

/** What {@link Driver.setQuality} may be told. */
export interface QualityOptions extends Patience {
  /** Why, such as `"COMMUNICATION_FAILURE"`. */
  readonly reason?: Reason;
  /** When it happened. It is now unless it is given. */
  readonly time?: Date;
}

/** What {@link Driver.publish} may be told. */
export interface PublishOptions extends QualityOptions {
  /** Whether it can be trusted. It is `"good"` unless it is given. */
  readonly quality?: Quality;
  /**
   * They are old values, such as those that the program kept while there was no connection.
   * They only go to the history, and what the variables have now does not change.
   */
  readonly isLate?: boolean;
}

/**
 * Connects the program of an External driver: one that takes to Cokuyo a machine or a system
 * of your own. Only in Node.js, since a page would show its token to whoever opens it.
 *
 * It uses only the variables in the table of that driver, and stays connected until
 * {@link Driver.close}.
 *
 * @param address Such as `"https://planta-norte"` or `"planta-norte:8443"`.
 * @throws {CokuyoError} When the server cannot be reached or refuses the token. It is a
 * {@link ServerError} with `"UNAVAILABLE"` while the driver is disabled.
 */
export async function connectDriver(address: string, options: DriverOptions): Promise<Driver> {
  if (isBrowser()) {
    throw new InvalidError("a driver runs in Node.js: a page would show its token to whoever opens it");
  }
  const auth = await Auth.logIn(new Http(serverUrl(address)), { driver: options.token });
  return new Driver(auth, options);
}

/** The program of an External driver at work. It comes from {@link connectDriver}. */
export class Driver {
  readonly #publisher = new Publisher();
  readonly #live: Live;
  readonly #client: Client;
  /** The id of each path that was published. */
  readonly #ids = new Map<string, number>();
  /** The last search of ids, which the next publish waits for, to keep the order. */
  #finding: Promise<unknown> | undefined;

  /** @internal */
  constructor(auth: Auth, { onConnection }: ConnectOptions) {
    this.#live = new Live(auth, onConnection, this.#publisher);
    this.#client = new Client(auth, this.#live);
  }

  /**
   * Gives a variable the value that its device has now, and waits until it is stored.
   *
   * If the connection is lost before the answer, it is sent again for a while, in the same
   * order, and never stored twice.
   *
   * @throws {WriteUnknownError} When no answer came in time, so it may be stored or not.
   * @throws {ReplacedError} When another program took the place of this one.
   * @throws {CokuyoError} When it is not stored.
   */
  publish(variable: VariableRef, value: Data, options?: PublishOptions): Promise<void> {
    return this.publishAll([[variable, value]], options);
  }

  /**
   * Gives several values at once, in their order, 10,000 at most: all of them, or none. It is
   * as {@link Driver.publish}, with a `Map` or with pairs of a variable and its value.
   *
   * @throws {VariablesError} When some variables do not exist. If they were removed just now,
   * the others are stored, and the error says so.
   */
  async publishAll(
    values: Iterable<readonly [variable: VariableRef, value: Data]>,
    {
      time = new Date(),
      quality = "good",
      reason,
      isLate = false,
      giveUpAfter = PATIENCE,
    }: PublishOptions = {},
  ): Promise<void> {
    const said = { sourceTimeUs: microseconds(time), ...writeQuality(quality, reason) };
    const all = Array.from(values, ([name, data]): [VariableRef, Said["reading"]] => [
      name,
      { case: "value", value: { data: { data: writeData(data) }, ...said } },
    ]);
    await this.#publish(all, isLate, giveUpAfter);
  }

  /**
   * Changes only the quality of some variables, which keep the data they have, such as when
   * their device does not answer. The rest is as in {@link Driver.publishAll}.
   */
  async setQuality(
    named: VariableRef | Iterable<VariableRef>,
    quality: Quality,
    { reason, time = new Date(), giveUpAfter = PATIENCE }: QualityOptions = {},
  ): Promise<void> {
    const value = { sourceTimeUs: microseconds(time), ...writeQuality(quality, reason) };
    const all = variables(named).map((name): [VariableRef, Said["reading"]] => [
      name,
      { case: "quality", value },
    ]);
    await this.#publish(all, false, giveUpAfter);
  }

  /**
   * Takes to the device the new values of some variables, whoever gives them, 10,000 at most:
   *
   * ```js
   * for await (const news of await oven.commands("/north/oven/target")) {
   *   if (news.type === "command") {
   *     try {
   *       await heatTo(news.value.data);
   *       await news.applied();
   *     } catch (error) {
   *       await news.failed(error);
   *     }
   *   }
   * }
   * ```
   *
   * They arrive in order, and none is given twice. While the program is away, whoever writes
   * one of those variables is told at once that the driver is not connected, and it never
   * arrives late. The values that this driver gives do not come back.
   *
   * @throws {VariablesError} When some of them cannot be taken. It says which.
   * @throws {CokuyoError} When it could not begin. The `for await` fails when another program
   * takes the place of this one, or with 50,000 commands waiting for the program.
   */
  async commands(
    named: VariableRef | Iterable<VariableRef>,
    { giveUpAfter = PATIENCE }: Patience = {},
  ): Promise<Following<CommandNews>> {
    checkWait("giveUpAfter", giveUpAfter);
    const names = some(named);
    // Two subscriptions would give them out of order.
    if (names.length > MAX_ITEMS) {
      throw new InvalidError(`the commands of at most ${MAX_ITEMS} variables can be taken at once`);
    }
    const commands = new Commands(names, {
      command: (arrived) => new Command(arrived, (failure) => this.#answer(arrived, failure)),
      notRead: (arrived) => {
        const answer = this.#answer(arrived, "the driver does not know this type of value");
        // Whoever wrote it is told by the server that nobody answered.
        answer.catch(() => undefined);
      },
    });
    const { stop } = await this.#live.follow(commands, giveUpAfter);
    commands.stop = stop;
    return new Following(commands.feed, stop);
  }

  /** Reads what some variables have now, as `Client.read`. */
  read(variable: VariableRef, options?: Patience): Promise<Reading>;
  read(variables: Iterable<VariableRef>, options?: Patience): Promise<Reading[]>;
  read(named: VariableRef | Iterable<VariableRef>, options?: Patience): Promise<Reading | Reading[]> {
    // Each one is of one of the two kinds that the client takes.
    return this.#client.read(named as VariableRef, options);
  }

  /** Follows the last value of some variables, as `Client.follow`. */
  follow(named: VariableRef | Iterable<VariableRef>, options?: FollowOptions): Promise<Following> {
    return this.#client.follow(named, options);
  }

  /** Follows every change of some variables, as `Client.followEvery`. */
  followEvery(
    named: VariableRef | Iterable<VariableRef>,
    options?: FollowEveryOptions,
  ): Promise<FollowingEvery> {
    return this.#client.followEvery(named, options);
  }

  /** How the connection is, for a program that shows it or logs it. */
  get connection(): Connection {
    return this.#live.connection;
  }

  /**
   * Closes the connection, and ends all that the program does with it. The server marks the
   * variables of the driver as not trusted. What waits for an answer may be stored or not.
   */
  close(): void {
    this.#live.close();
  }

  async #publish(
    all: readonly (readonly [VariableRef, Said["reading"]])[],
    isLate: boolean,
    patience: number,
  ): Promise<void> {
    checkWait("giveUpAfter", patience);
    if (this.#live.isClosed) {
      throw new ClosedError();
    }
    if (all.length > MAX_ITEMS) {
      throw new InvalidError(`at most ${MAX_ITEMS} values can be published at once`);
    }
    if (all.length === 0) {
      return;
    }
    const until = Date.now() + patience;
    const names = variables(all.map(([name]) => name));
    const ids = this.#known(names) ?? (await this.#find(names, until));
    const readings = all.map(([, reading], position) => ({
      variable: BigInt(ids[position] as number),
      reading: reading as Said["reading"] & {},
    }));
    let gone: readonly bigint[];
    try {
      gone = await this.#publisher.publish(readings, isLate, Math.max(until - Date.now(), 0));
    } catch (error) {
      if (error instanceof ServerError) {
        this.#forget(names);
      }
      throw error;
    }
    if (gone.length > 0) {
      this.#forget(names);
      const removed = names.filter((_, position) => gone.includes(BigInt(ids[position] as number)));
      const why = { code: ErrorCode.NOT_FOUND, message: "it was removed; the others are stored" };
      throw new VariablesError(removed.map((name) => [name, new ServerError(why)]));
    }
  }

  /** The id of each variable, when none has to be asked for. */
  #known(names: readonly VariableRef[]): number[] | undefined {
    const ids = names.map((name) => (typeof name === "number" ? name : this.#ids.get(name)));
    return this.#finding || ids.includes(undefined) ? undefined : (ids as number[]);
  }

  /** Asks for the ids of the paths that were not published before, one search after another. */
  async #find(names: readonly VariableRef[], until: number): Promise<number[]> {
    const before = this.#finding;
    const finding = (async () => {
      // Whoever asked for it knows why it failed.
      await before?.catch(() => undefined);
      const missing = names.filter((name) => typeof name === "string" && !this.#ids.has(name));
      if (missing.length > 0) {
        const giveUpAfter = Math.max(until - Date.now(), 0);
        for (const { name, id } of await this.#client.read(new Set(missing), { giveUpAfter })) {
          this.#ids.set(String(name), id);
        }
      }
      return names.map((name) => (typeof name === "number" ? name : (this.#ids.get(name) as number)));
    })();
    this.#finding = finding;
    try {
      return await finding;
    } finally {
      if (this.#finding === finding) {
        this.#finding = undefined;
      }
    }
  }

  /** Their paths may be of other variables now. */
  #forget(names: readonly VariableRef[]): void {
    for (const name of names) {
      this.#ids.delete(String(name));
    }
  }

  async #answer({ id, writeId, seq }: Omit<Arrived, "value">, failure: string | undefined): Promise<void> {
    const value = {
      ...(writeId === undefined ? {} : { writeId }),
      seq,
      sourceTimeUs: microseconds(new Date()),
      applied: failure === undefined,
      failure: failure ?? "",
    };
    const reading: Said = { variable: BigInt(id), reading: { case: "writeResult", value } };
    // If the variable was removed, there is nobody to tell.
    await this.#publisher.publish([reading], false, PATIENCE);
  }
}
