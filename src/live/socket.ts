import { create, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { openWebSocket } from "#websocket";
import type { Auth, Token } from "../auth.js";
import {
  CokuyoError,
  explain,
  InvalidError,
  isOfTheToken,
  NotConnectedError,
  NotUnderstoodError,
  ReplacedError,
  ServerError,
  SessionEndedError,
} from "../errors.js";
import type { Error as WireError } from "../generated/cokuyo/v1/error_pb.js";
import {
  ClientMessageSchema,
  GoodbyeReason,
  type ServerMessage,
  ServerMessageSchema,
} from "../generated/cokuyo/v1/live_pb.js";
import { VERSION } from "../generated/version.js";
import { notConnected, read } from "../rest.js";
import { after } from "./timer.js";

const PATH = "/api/v1/live";

/** The version of the protocol that the SDK speaks. */
const PROTOCOL = { major: 1, minor: 0 };

/** What the close codes of the server start from. */
const CLOSE_CODES = 4000;

/** How long to wait for the connection, and then for the session, in milliseconds. */
const CONNECTING = 10_000;

/** How many times the interval between two pings may pass without hearing anything. */
const MISSED_PINGS = 3;

/** How long to read what may be waiting, before taking the server for dead. */
const LAST_CHANCE = 100;

/** What the server asks for when it does not say, in milliseconds. */
const PING_INTERVAL = 10_000;

/** What to do after a failure. */
export type Next =
  /** Connect again at once. */
  | "at once"
  /** The same, with another token. */
  | "with another token"
  /** Connect again after some time, which is at least these milliseconds. */
  | { readonly after: number }
  /** The program has to do something. */
  | "stop";

/** Why there is no connection. */
export interface Failure {
  readonly error: CokuyoError;
  readonly next: Next;
}

/** What a connection tells. */
export interface Listener {
  opened(): void;
  received(message: ServerMessage["message"]): void;
  /** It is the last thing that it tells. */
  failed(failure: Failure): void;
}

/** One connection of the live channel, from Hello to Goodbye. */
export class Socket {
  readonly #auth: Auth;
  readonly #token: Token;
  readonly #listener: Listener;
  readonly #socket: WebSocket;
  /** The number of the last thing that a driver published and is stored. */
  lastPublish = 0n;
  /** The largest message that the server takes, in bytes. */
  #maxMessage = Number.POSITIVE_INFINITY;
  /** How long the server may say nothing, in milliseconds. */
  #silence = CONNECTING;
  #heard = performance.now();
  #stopListening: () => void;
  #isOver = false;

  constructor(auth: Auth, token: Token, listener: Listener) {
    this.#auth = auth;
    this.#token = token;
    this.#listener = listener;
    const url = new URL(PATH, auth.http.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.#socket = openWebSocket(url);
    this.#socket.binaryType = "arraybuffer";
    this.#stopListening = after(this.#silence, () => this.#checkSilence());

    let why = "the connection failed";
    let isOpen = false;
    this.#socket.onopen = () => {
      isOpen = true;
      this.#heard = performance.now();
      this.#hello();
    };
    this.#socket.onmessage = ({ data }) => this.#receive(data);
    this.#socket.onerror = (event) => {
      if ("message" in event && event.message) {
        why = String(event.message);
      }
    };
    this.#socket.onclose = ({ code }) => {
      if (code > CLOSE_CODES) {
        this.fail(closed(code - CLOSE_CODES));
      } else if (isOpen) {
        this.fail(closed(GoodbyeReason.UNSPECIFIED));
      } else {
        this.fail(failure(notConnected(auth.http.server, why)));
      }
    };
  }

  #hello(): void {
    this.send({
      case: "hello",
      value: {
        protocol: PROTOCOL,
        client: this.#auth.kind,
        clientVersion: VERSION,
        accessToken: this.#token.secret ?? "",
      },
    });
  }

  /** Sends a message, unless the server would not take one so large. */
  send(message: MessageInitShape<typeof ClientMessageSchema>["message"] & {}): void {
    const bytes = toBinary(ClientMessageSchema, create(ClientMessageSchema, { message }));
    if (bytes.length > this.#maxMessage) {
      throw new InvalidError(
        `the request has ${bytes.length} bytes, and the server takes ${this.#maxMessage} at most`,
      );
    }
    this.#socket.send(bytes as Uint8Array<ArrayBuffer>);
  }

  /** Closes it, and tells nothing more. */
  close(): void {
    this.#isOver = true;
    this.#stopListening();
    this.#socket.close();
  }

  /** Closes it, and tells why. */
  fail(failure: Failure): void {
    if (!this.#isOver) {
      this.close();
      this.#listener.failed(failure);
    }
  }

  #checkSilence(isLastChance = false): void {
    const left = this.#heard + this.#silence - performance.now();
    if (left > 0) {
      this.#stopListening = after(left, () => this.#checkSilence());
    } else if (!isLastChance) {
      // If the program was busy, what the server said is still to be read.
      this.#stopListening = after(LAST_CHANCE, () => this.#checkSilence(true));
    } else {
      this.fail(failure(new NotConnectedError("the server has said nothing for too long")));
    }
  }

  #receive(data: unknown): void {
    if (this.#isOver) {
      return;
    }
    this.#heard = performance.now();
    if (!(data instanceof ArrayBuffer)) {
      return;
    }
    let message: ServerMessage["message"];
    try {
      message = read(ServerMessageSchema, new Uint8Array(data)).message;
    } catch (error) {
      this.fail(failure(error));
      return;
    }
    switch (message.case) {
      case "ping":
        this.send({ case: "pong", value: {} });
        break;
      case "goodbye":
        this.fail(closed(message.value.reason, message.value.error));
        break;
      case "welcome": {
        const { pingIntervalMs, maxMessageBytes } = message.value.limits ?? {};
        this.#silence = (pingIntervalMs || PING_INTERVAL) * MISSED_PINGS;
        this.lastPublish = message.value.lastPublish ?? 0n;
        this.#maxMessage = maxMessageBytes || Number.POSITIVE_INFINITY;
        this.#stopListening();
        this.#checkSilence();
        this.#listener.opened();
        break;
      }
      // It is of a newer server.
      case undefined:
        break;
      default:
        this.#listener.received(message);
    }
  }
}

/** What to do after an error. */
export function failure(error: unknown): Failure {
  if (error instanceof ServerError) {
    const isPassing = ["UNAVAILABLE", "RATE_LIMITED", "INTERNAL"].includes(error.code) || error.isRetryable;
    return { error, next: isPassing ? { after: error.retryAfter ?? 0 } : "stop" };
  }
  if (error instanceof InvalidError || error instanceof SessionEndedError) {
    return { error, next: "stop" };
  }
  const known =
    error instanceof CokuyoError ? error : new NotConnectedError(explain(error), { cause: error });
  return { error: known, next: { after: 0 } };
}

/** The server closed the connection, and may have said why. */
function closed(reason: GoodbyeReason, detail?: WireError): Failure {
  const said = detail && new ServerError(detail);
  const because = (why: string) =>
    new NotConnectedError(said ? `${why}: ${said.message}` : why, { cause: said });
  switch (reason) {
    case GoodbyeReason.REFUSED:
      if (isOfTheToken(said)) {
        return { error: said, next: "with another token" };
      }
      return failure(said ?? new NotUnderstoodError("it refused the session without a reason"));
    case GoodbyeReason.TOKEN_EXPIRED:
      return { error: because("the access token expired"), next: "with another token" };
    case GoodbyeReason.REVOKED:
      return { error: because("the session or its token was revoked"), next: "with another token" };
    case GoodbyeReason.PERMISSIONS_CHANGED:
      return { error: because("the permissions of the account changed"), next: "at once" };
    case GoodbyeReason.REPLACED:
      return { error: new ReplacedError(), next: "stop" };
    case GoodbyeReason.SHUTTING_DOWN:
      return { error: because("the server is stopping"), next: "at once" };
    case GoodbyeReason.TOO_SLOW:
      return { error: because("this program did not take what the server sent"), next: { after: 0 } };
    default:
      return { error: because("the server closed the connection"), next: { after: said?.retryAfter ?? 0 } };
  }
}
