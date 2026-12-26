import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Auth, Token } from "../auth.js";
import {
  ClosedError,
  type CokuyoError,
  isOfTheToken,
  NoAnswerError,
  NotConnectedError,
  NotUnderstoodError,
  ServerError,
  WriteUnknownError,
} from "../errors.js";
import type { Reply, RequestSchema, ServerMessage } from "../generated/cokuyo/v1/live_pb.js";
import type { Publisher } from "./publisher.js";
import { type Failure, failure, Socket } from "./socket.js";
import { after } from "./timer.js";

/** What a request asks. */
export type Body = MessageInitShape<typeof RequestSchema>["body"] & {};

/** What the server answers, when it does not refuse it. */
export type Answer = Exclude<Reply["result"], { case: "error" | undefined }>;

/** How long something is insisted on, when the program does not say. */
export const PATIENCE = 10_000;

/** How many requests wait for an answer at the same time. The server does not read
 * more than 64. */
const MAX_REQUESTS = 60;

/** The longest wait before connecting again, in milliseconds. */
const MAX_WAIT = 30_000;

/** How long a connection lasts to be a good one, after which the waits start from
 * the shortest again. */
const STEADY = 30_000;

/** How long to wait before asking again for a subscription or a token that the
 * server could not give. */
const AGAIN = 5_000;

/** The least that a token lasts here, in milliseconds, also with a wrong clock. */
const SHORTEST_TOKEN = 1_000;

/** How the live connection of a client is. */
export type Connection =
  /** `"idle"` when nothing needs it. */
  | { readonly state: "idle" | "connecting" | "open" }
  /** The SDK keeps trying while something needs it. */
  | { readonly state: "lost"; readonly error: CokuyoError };

/** Something that the program follows, seen from the connection. */
export interface Follows {
  /** What to ask for, from the beginning, on a new connection. */
  subscribe(number: number): Body;
  /**
   * The answer to it. It gives what to ask for next, when one request was not
   * enough, and fails when the program has just asked for it and part of it cannot
   * be followed.
   */
  answered(answer: Answer, number: number): Body | undefined;
  /** Something that the server sent of it. */
  receive(message: ServerMessage["message"]): void;
  /** Whether the program has so much to take that the server should wait. */
  readonly isFull: boolean;
  /** The connection is lost. */
  lost(): void;
  /** It is no longer followed: because of an error, or because the program closed
   * the client. */
  end(error?: CokuyoError): void;
}

/** Something asked once. */
interface Ask {
  readonly body: Body;
  readonly isWrite: boolean;
  /** When it is given up on, as `Date.now()` says it. */
  readonly until: number;
  readonly resolve: (answer: Answer) => void;
  readonly reject: (error: CokuyoError) => void;
  readonly stopWaiting: () => void;
  /** Whether it was sent on this connection. */
  isSent: boolean;
  /** On how many it was sent. After the first, the server may have done it. */
  timesSent: number;
}

/** Something followed. */
interface Followed {
  readonly what: Follows;
  /**
   * Where it is on this connection. Its number is that of its subscription. When it
   * is paused, the program has too much to take, so it is closed for now.
   */
  place:
    | { readonly is: "wanted" | "delayed" | "paused" }
    | { readonly is: "asked" | "open"; readonly number: number };
  /** Whoever waits for it to be open for the first time. */
  opening: { resolve(): void; reject(error: CokuyoError): void } | undefined;
  /** Stops the wait of `opening`. */
  stopWaiting: () => void;
  /** Stops the wait of a place that is delayed. */
  stopDelaying: () => void;
}

/** What there is while a connection lasts. */
interface Line {
  readonly socket: Socket;
  token: Token;
  /** What to do with each answer, by the number of its request. */
  readonly waiting: Map<number, (reply: Answer | CokuyoError) => void>;
  /** What each subscription is of, by its number. */
  readonly subscriptions: Map<number, Followed>;
  lastNumber: number;
  stopRenewing: () => void;
}

/**
 * Keeps one connection for everything that the program asks and follows, and opens
 * another when it is lost. It opens the first time that something needs it.
 */
export class Live {
  readonly #auth: Auth;
  readonly #tell: ((connection: Connection) => void) | undefined;
  /** What a driver publishes. A client of an account has none. */
  readonly #publisher: Publisher | undefined;
  #connection: Connection = { state: "idle" };
  /** In the order they were asked, by the numbers of their requests. */
  readonly #asks = new Map<number, Ask>();
  readonly #followed = new Set<Followed>();
  #lastRequest = 0;
  /** The connection, once its session is open. */
  #line: Line | undefined;
  #isWorking = false;
  #isClosed = false;
  /** Why a driver does nothing more, although the program did not close it. */
  #over: CokuyoError | undefined;
  /** Ends what the work is waiting for. */
  #wake: () => void = () => {};

  constructor(auth: Auth, tell?: (connection: Connection) => void, publisher?: Publisher) {
    this.#auth = auth;
    this.#tell = tell;
    this.#publisher = publisher;
    if (publisher) {
      publisher.start({
        changed: () => this.#work(),
        whyNot: () => this.#whyNot() ?? new NotConnectedError("the server takes too long"),
      });
      this.#work();
    }
  }

  get connection(): Connection {
    return this.#connection;
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** Why nothing else can be asked. */
  get #ended(): CokuyoError | undefined {
    return this.#isClosed ? new ClosedError() : this.#over;
  }

  /** Asks something once, and insists on it for a while if the connection is lost. */
  ask(body: Body, isWrite: boolean, patience: number): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const ended = this.#ended;
      if (ended) {
        reject(ended);
        return;
      }
      this.#lastRequest += 1;
      const id = this.#lastRequest;
      const stopWaiting = after(patience, () => this.#expire(id));
      const until = Date.now() + patience;
      this.#asks.set(id, { body, isWrite, until, resolve, reject, stopWaiting, isSent: false, timesSent: 0 });
      this.#work();
    });
  }

  /** Follows something, until what it gives is called. */
  async follow(what: Follows, patience: number): Promise<{ resume(): void; stop(): void }> {
    const ended = this.#ended;
    if (ended) {
      throw ended;
    }
    const followed: Followed = {
      what,
      place: { is: "wanted" },
      opening: undefined,
      stopWaiting: () => {},
      stopDelaying: () => {},
    };
    await new Promise<void>((resolve, reject) => {
      followed.opening = { resolve, reject };
      followed.stopWaiting = after(patience, () => {
        // If it opens later, there is nobody to follow it, so it is closed.
        this.#end(followed, this.#whyNot() ?? new NoAnswerError());
      });
      this.#followed.add(followed);
      this.#work();
    });
    return {
      resume: () => {
        if (followed.place.is === "paused") {
          followed.place = { is: "wanted" };
          this.#sendWhatWaits();
        }
      },
      stop: () => this.#unfollow(followed),
    };
  }

  /** Closes the connection, and ends all that the program asked and follows. */
  close(): void {
    this.#isClosed = true;
    this.#endAll(new ClosedError(), undefined);
    this.#wake();
  }

  #set(connection: Connection): void {
    if (connection.state === this.#connection.state && connection.state !== "lost") {
      return;
    }
    this.#connection = connection;
    const tell = this.#tell;
    if (tell) {
      // What it throws is of the program, and stops nothing here.
      queueMicrotask(() => tell(connection));
    }
  }

  get #isNeeded(): boolean {
    // A driver is connected also when it says nothing.
    const isDriver = this.#publisher !== undefined && !this.#ended;
    return isDriver || this.#asks.size > 0 || this.#followed.size > 0;
  }

  /** Why there is no connection. */
  #whyNot(): NotConnectedError | undefined {
    if (this.#connection.state !== "lost") {
      return undefined;
    }
    const { error } = this.#connection;
    return error instanceof NotConnectedError
      ? error
      : new NotConnectedError(error.message, { cause: error });
  }

  /** Something new is needed. */
  #work(): void {
    if (this.#isWorking) {
      this.#sendWhatWaits();
      return;
    }
    this.#isWorking = true;
    void this.#keepConnected().finally(() => {
      this.#isWorking = false;
      if (!this.#over || this.#isClosed) {
        this.#set({ state: "idle" });
      }
      // It may have been needed again just now.
      if (this.#isNeeded) {
        this.#work();
      }
    });
  }

  /** Works while something needs the connection. It never fails. */
  async #keepConnected(): Promise<void> {
    let attempts = 0;
    let refused: Token | undefined;
    let isTokenInDoubt = false;
    while (this.#isNeeded) {
      if (this.#connection.state !== "lost") {
        this.#set({ state: "connecting" });
      }
      const { error, next, token, lasted } = await this.#useConnection(refused);
      if (this.#isClosed) {
        return;
      }
      this.#lost(error);
      // Hello may be what finds out that a token ended, but only once.
      const isRefused = isOfTheToken(error);
      if (next === "stop" || (isRefused && isTokenInDoubt)) {
        // A driver that was replaced would take the place of the other one.
        this.#over = this.#publisher && error;
        this.#endAll(error, error);
        return;
      }
      isTokenInDoubt = isRefused;
      refused = next === "with another token" ? token : undefined;
      if (lasted >= STEADY) {
        attempts = 0;
      }
      if (isRefused || (typeof next === "string" && attempts === 0)) {
        attempts += isRefused ? 0 : 1;
        continue;
      }
      if (this.#isNeeded) {
        await this.#pause(Math.max(wait(attempts), typeof next === "string" ? 0 : next.after));
      }
      attempts += 1;
    }
  }

  /** Waits while something needs the connection. */
  #pause(wait: number): Promise<void> {
    return new Promise((resolve) => {
      const stop = after(wait, resolve);
      this.#wake = () => {
        stop();
        resolve();
      };
    });
  }

  /**
   * Opens a connection and uses it until it fails. It gives why, the token that it
   * had and how long it lasted, in milliseconds.
   */
  async #useConnection(refused?: Token): Promise<Failure & { token?: Token; lasted: number }> {
    let token: Token;
    try {
      token = await this.#auth.token(refused);
    } catch (error) {
      return { ...failure(error), lasted: 0 };
    }
    return new Promise((resolve) => {
      if (!this.#isNeeded) {
        resolve({ ...failure(new ClosedError()), lasted: 0 });
        return;
      }
      let socket: Socket;
      let line: Line | undefined;
      let since = Number.POSITIVE_INFINITY;
      const end = (failure: Failure) => {
        line?.stopRenewing();
        this.#line = undefined;
        const lasted = Math.max(performance.now() - since, 0);
        resolve({ ...failure, token: line?.token ?? token, lasted });
      };
      this.#wake = () => {
        if (this.#isClosed) {
          socket?.close();
          end(failure(new ClosedError()));
        }
      };
      try {
        socket = new Socket(this.#auth, token, {
          opened: () => {
            since = performance.now();
            line = {
              socket,
              token,
              waiting: new Map(),
              subscriptions: new Map(),
              lastNumber: 0,
              stopRenewing: () => {},
            };
            this.#line = line;
            this.#renew(line, token.renewAt - Date.now());
            this.#publisher?.opened(socket.lastPublish);
            this.#set({ state: "open" });
            this.#sendWhatWaits();
          },
          received: (message) => {
            if (line) {
              this.#receive(line, message);
            }
          },
          failed: end,
        });
      } catch (error) {
        end(failure(error));
      }
    });
  }

  /** Brings the next token, once it is time to ask for it. */
  #renew(line: Line, wait: number): void {
    line.stopRenewing = after(Math.max(wait, SHORTEST_TOKEN), () => void this.#bringToken(line));
  }

  async #bringToken(line: Line): Promise<void> {
    try {
      // Always another one: a timer may end a little before the clock says so.
      const token = await this.#auth.token(line.token);
      if (this.#line !== line || token.secret === undefined) {
        return;
      }
      const body: Body = { case: "refreshSession", value: { accessToken: token.secret } };
      this.#request(line, this.#nextRequest(), body, (answer) => {
        if (answer instanceof Error) {
          line.socket.fail({ error: answer, next: "with another token" });
        }
      });
      line.token = token;
      this.#renew(line, token.renewAt - Date.now());
    } catch {
      // The connection goes on until the token it has ends, and then it says why.
      if (this.#line === line) {
        this.#renew(line, AGAIN);
      }
    }
  }

  #nextRequest(): number {
    this.#lastRequest += 1;
    return this.#lastRequest;
  }

  #request(line: Line, id: number, body: Body, answered: (answer: Answer | CokuyoError) => void): void {
    line.socket.send({ case: "request", value: { requestId: BigInt(id), body } });
    line.waiting.set(id, answered);
  }

  /** Sends what is not on this connection yet, as far as there is room. */
  #sendWhatWaits(): void {
    const line = this.#line;
    if (!line) {
      return;
    }
    const room = () => MAX_REQUESTS - line.waiting.size - (this.#publisher?.inFlight ?? 0);
    const hasRoom = () => room() > 0;
    for (const followed of this.#followed) {
      if (!hasRoom()) {
        return;
      }
      if (followed.place.is === "wanted") {
        this.#subscribe(line, followed);
      }
    }
    for (const [id, ask] of this.#asks) {
      if (!hasRoom()) {
        return;
      }
      if (ask.isSent) {
        continue;
      }
      // The timers do not run while a computer or a page sleeps. An order that was
      // given before is not sent when it wakes up.
      if (Date.now() >= ask.until) {
        this.#expire(id);
        continue;
      }
      try {
        this.#request(line, id, ask.body, (answer) => this.#finish(id, answer));
        ask.isSent = true;
        ask.timesSent += 1;
      } catch (error) {
        this.#giveUp(id, failure(error).error);
      }
    }
    this.#publisher?.send(room(), (value) => line.socket.send({ case: "publish", value }));
  }

  /** The answer to something asked once, which may have been given up on. */
  #finish(id: number, answer: Answer | CokuyoError): void {
    const ask = this.#take(id);
    if (!ask) {
      return;
    }
    if (!(answer instanceof Error)) {
      ask.resolve(answer);
      return;
    }
    // The server looks first at whether it did it before, but in a fault it says
    // nothing of the first time.
    const isFault = !(answer instanceof ServerError) || ["UNAVAILABLE", "INTERNAL"].includes(answer.code);
    const isUnknown = ask.isWrite && ask.timesSent > 1 && isFault;
    ask.reject(isUnknown ? new WriteUnknownError({ cause: answer }) : answer);
  }

  /** It will not be sent again, and this is why. */
  #giveUp(id: number, why: CokuyoError): void {
    const ask = this.#take(id);
    ask?.reject(ask.isWrite && ask.timesSent > 0 ? new WriteUnknownError({ cause: why }) : why);
  }

  #take(id: number): Ask | undefined {
    const ask = this.#asks.get(id);
    ask?.stopWaiting();
    this.#asks.delete(id);
    this.#restIfNotNeeded();
    return ask;
  }

  /** Something asked has waited too long. */
  #expire(id: number): void {
    const isSent = this.#asks.get(id)?.isSent;
    const late = isSent ? new NoAnswerError() : new NotConnectedError("the server takes too long");
    this.#giveUp(id, this.#whyNot() ?? late);
  }

  /** Nothing is waited for before a connection that nothing needs. */
  #restIfNotNeeded(): void {
    if (!this.#isNeeded) {
      this.#wake();
    }
  }

  #subscribe(line: Line, followed: Followed): void {
    line.lastNumber += 1;
    const number = line.lastNumber;
    line.subscriptions.set(number, followed);
    followed.place = { is: "asked", number };
    this.#askFor(line, followed, number, followed.what.subscribe(number));
  }

  #askFor(line: Line, followed: Followed, number: number, body: Body): void {
    try {
      this.#request(line, this.#nextRequest(), body, (answer) =>
        this.#followAnswered(line, followed, number, answer),
      );
    } catch (error) {
      this.#end(followed, failure(error).error);
    }
  }

  #followAnswered(line: Line, followed: Followed, number: number, answer: Answer | CokuyoError): void {
    if (!this.#followed.has(followed)) {
      // The program stopped following it meanwhile.
      this.#unsubscribe(line, number);
      return;
    }
    let error: CokuyoError;
    try {
      if (answer instanceof Error) {
        throw answer;
      }
      const more = followed.what.answered(answer, number);
      if (more) {
        this.#askFor(line, followed, number, more);
        return;
      }
      followed.place = { is: "open", number };
      if (followed.opening) {
        followed.stopWaiting();
        followed.opening.resolve();
        followed.opening = undefined;
      }
      return;
    } catch (caught) {
      error = failure(caught).error;
    }
    this.#unsubscribe(line, number);
    if (!(error instanceof ServerError) || !error.isRetryable) {
      this.#end(followed, error);
      return;
    }
    followed.what.lost();
    followed.place = { is: "delayed" };
    followed.stopDelaying = after(error.retryAfter ?? AGAIN, () => {
      followed.place = { is: "wanted" };
      this.#sendWhatWaits();
    });
  }

  #unsubscribe(line: Line, number: number): void {
    line.subscriptions.delete(number);
    // It fails when it was already closed.
    this.#request(
      line,
      this.#nextRequest(),
      { case: "unsubscribe", value: { subscription: number } },
      () => {},
    );
  }

  #unfollow(followed: Followed): void {
    if (this.#followed.delete(followed)) {
      followed.stopWaiting();
      followed.stopDelaying();
      if (followed.place.is === "open" && this.#line) {
        this.#unsubscribe(this.#line, followed.place.number);
      }
      this.#restIfNotNeeded();
    }
  }

  /** It is no longer followed, without an error when the program closed the client. */
  #end(followed: Followed, error: CokuyoError | undefined): void {
    this.#followed.delete(followed);
    followed.stopWaiting();
    followed.stopDelaying();
    followed.opening?.reject(error ?? new ClosedError());
    followed.what.end(error);
    this.#restIfNotNeeded();
  }

  #receive(line: Line, message: ServerMessage["message"]): void {
    switch (message.case) {
      case "reply":
        this.#answered(line, message.value);
        break;
      case "update":
      case "alarmUpdate":
      case "gap": {
        // It may be of a subscription that has just been closed.
        const followed = line.subscriptions.get(message.value.subscription);
        if (!followed || !this.#followed.has(followed)) {
          break;
        }
        followed.what.receive(message);
        if (followed.place.is === "open" && followed.what.isFull) {
          const { number } = followed.place;
          followed.place = { is: "paused" };
          this.#unsubscribe(line, number);
        }
        break;
      }
      case "stored":
      case "notStored":
        this.#publisher?.received(message);
        this.#sendWhatWaits();
        break;
    }
  }

  #answered(line: Line, { requestId, result }: Reply): void {
    const id = Number(requestId);
    const answered = line.waiting.get(id);
    line.waiting.delete(id);
    if (result.case === undefined) {
      answered?.(new NotUnderstoodError("an answer without a result"));
    } else {
      answered?.(result.case === "error" ? new ServerError(result.value) : result);
    }
    this.#sendWhatWaits();
  }

  /** The connection is lost, or there was none. */
  #lost(error: CokuyoError): void {
    this.#set({ state: "lost", error });
    for (const ask of this.#asks.values()) {
      ask.isSent = false;
    }
    for (const followed of this.#followed) {
      followed.stopDelaying();
      if (followed.place.is !== "paused") {
        followed.place = { is: "wanted" };
      }
      followed.what.lost();
    }
    this.#publisher?.lost();
  }

  #endAll(ofAsks: CokuyoError, ofFollowed: CokuyoError | undefined): void {
    for (const id of [...this.#asks.keys()]) {
      this.#giveUp(id, ofAsks);
    }
    for (const followed of [...this.#followed]) {
      this.#end(followed, ofFollowed);
    }
    this.#publisher?.stop(ofAsks);
  }
}

/**
 * How long to wait before connecting again, in milliseconds: about 1 second, 2, 4,
 * and so on, but not all the clients at the same time.
 */
function wait(attempts: number): number {
  return Math.min(1000 * 2 ** Math.min(attempts, 5), MAX_WAIT) * (0.75 + Math.random() / 2);
}
