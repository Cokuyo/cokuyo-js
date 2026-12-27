import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline, Readable } from "node:stream";
import type { TestContext } from "node:test";
import { create, type DescMessage, fromBinary, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { type WebSocket, WebSocketServer } from "ws";
import {
  ChangePasswordResponseSchema,
  GetCurrentAccountResponseSchema,
  LoginDriverResponseSchema,
  LoginResponseSchema,
  LoginServiceResponseSchema,
  LogoutResponseSchema,
  RefreshLoginRequestSchema,
  RefreshLoginResponseSchema,
  type SessionSchema,
} from "../dist/generated/lirays/v1/auth_service_pb.js";
import { ErrorCode, ErrorSchema } from "../dist/generated/lirays/v1/error_pb.js";
import {
  type ClientMessage,
  ClientMessageSchema,
  type GoodbyeReason,
  type Hello,
  type ReplySchema,
  type Request,
  ServerMessageSchema,
} from "../dist/generated/lirays/v1/live_pb.js";
import type { Publish } from "../dist/generated/lirays/v1/publish_pb.js";
import {
  Quality,
  type ValueSchema,
  type VariableResultSchema,
} from "../dist/generated/lirays/v1/values_pb.js";
import { type Client, connect, connectDriver, type Driver } from "../dist/index.js";

const PROTOBUF = "application/x-protobuf";

/** How long a test waits for what must happen, in milliseconds. */
const PATIENCE = 10_000;

export const sleep = (wait: number) => new Promise<void>((resolve) => setTimeout(resolve, wait));

/** What a test waits for, or it fails. */
export async function soon<T>(action: Promise<T>, wait = PATIENCE): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("it took too long")), wait);
  });
  return Promise.race([action, late]).finally(() => clearTimeout(timer));
}

/** Whether something does not happen for a while. */
export async function isSilent(action: Promise<unknown>, wait: number): Promise<boolean> {
  return Promise.race([action.then(() => false), sleep(wait).then(() => true)]);
}

/** What arrives, for whoever waits for it. */
class Queue<T> {
  readonly #here: T[] = [];
  readonly #waiting: ((one: T) => void)[] = [];

  add(one: T): void {
    const waiting = this.#waiting.shift();
    if (waiting) {
      waiting(one);
    } else {
      this.#here.push(one);
    }
  }

  next(): Promise<T> {
    if (this.#here.length > 0) {
      return Promise.resolve(this.#here.shift() as T);
    }
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  /** Whether nothing arrives for a while. What arrives later is not lost. */
  async isEmptyFor(wait: number): Promise<boolean> {
    await sleep(wait);
    return this.#here.length === 0;
  }
}

/** A request that arrived. */
export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Uint8Array;
  /** The token it came with, or its cookie. */
  readonly proof: string;
}

/** An answer: the status, the type of its body and the body. */
export type Answer = readonly [
  status: number,
  headers: Record<string, string>,
  body: Uint8Array | string | Readable,
];

export function message<T extends DescMessage>(status: number, schema: T, init: MessageInitShape<T>): Answer {
  return [status, { "content-type": PROTOBUF }, toBinary(schema, create(schema, init))];
}

export function refusal(status: number, code: ErrorCode, text: string): Answer {
  return message(status, ErrorSchema, { code, message: text });
}

const COOKIE = "__Host-lirays";

function proofOf(headers: IncomingHttpHeaders): string {
  const cookie = headers.cookie?.split("; ").find((one) => one.startsWith(`${COOKIE}=`));
  return headers.authorization?.replace("Bearer ", "") ?? cookie?.slice(COOKIE.length + 1) ?? "";
}

/** The simulated server. */
export class Plant {
  readonly address: string;
  /** Every request that arrived. */
  readonly requests: Asked[] = [];
  /** What a test answers by itself, before the rest. */
  answer: (asked: Asked) => Answer | undefined | Promise<Answer | undefined> = () => undefined;
  /** How long the next access tokens last, in milliseconds. */
  tokensLast = 900_000;
  /** The site whose pages may ask, besides its own. */
  #allowed: string | undefined;
  /** The account of the cookie. */
  account = 1n;
  readonly #server: Server;
  readonly #live: WebSocketServer;
  readonly #lines = new Queue<Line>();
  readonly #clients: (Client | Driver)[] = [];
  /** How many sessions there were. Each one has a number. */
  #given = 0;
  /** The refresh token that still works. */
  #refresh = "";

  private constructor(server: Server) {
    this.#server = server;
    this.address = `http://localhost:${(server.address() as AddressInfo).port}`;
    server.on("request", async (request: IncomingMessage, response) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      const asked: Asked = {
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks),
        proof: proofOf(request.headers),
      };
      this.requests.push(asked);
      const [status, headers, body] = (await this.answer(asked)) ?? this.#answer(asked);
      response.writeHead(status, { ...headers, ...this.#forOtherSite() });
      if (body instanceof Readable) {
        // One that fails cuts the connection.
        pipeline(body, response, () => {});
      } else {
        response.end(body);
      }
    });
    this.#live = new WebSocketServer({ server, path: "/api/v1/live" });
    this.#live.on("connection", (socket, request) => this.#lines.add(new Line(socket, request.headers)));
  }

  /** Starts one, which stops when the test ends. */
  static async start(test: TestContext): Promise<Plant> {
    const server = createServer();
    server.listen(0, "localhost");
    await once(server, "listening");
    const plant = new Plant(server);
    test.after(() => plant.stop());
    return plant;
  }

  /** Lets the pages of another site ask. */
  allow(site: string): void {
    this.#allowed = site;
    this.answer = ({ method }) => (method === "OPTIONS" ? [204, {}, ""] : undefined);
  }

  #forOtherSite(): Record<string, string> {
    return this.#allowed === undefined
      ? {}
      : {
          "access-control-allow-origin": this.#allowed,
          "access-control-allow-headers": "accept, authorization, content-type",
        };
  }

  #session(isPerson: boolean): MessageInitShape<typeof SessionSchema> {
    this.#given += 1;
    this.#refresh = isPerson ? `refresh-${this.#given}` : "";
    // The clock that the client sees has only seconds.
    const expires = Date.now() + (this.tokensLast || -5_000);
    return {
      accessToken: `access-${this.#given}`,
      refreshToken: this.#refresh,
      expiresUs: BigInt(expires) * 1000n,
    };
  }

  #answer(asked: Asked): Answer {
    switch (asked.path) {
      case "/api/v1/auth/login": {
        const [status, headers, body] = message(200, LoginResponseSchema, { session: this.#session(true) });
        const cookie = `${COOKIE}=access-${this.#given}; Path=/; Secure; HttpOnly; SameSite=Strict`;
        return [status, { ...headers, "set-cookie": cookie }, body];
      }
      case "/api/v1/auth/service-login":
        return message(200, LoginServiceResponseSchema, { session: this.#session(false) });
      case "/api/v1/auth/driver-login":
        return message(200, LoginDriverResponseSchema, { session: this.#session(false) });
      case "/api/v1/auth/refresh":
        return fromBinary(RefreshLoginRequestSchema, asked.body).refreshToken === this.#refresh
          ? message(200, RefreshLoginResponseSchema, { session: this.#session(true) })
          : refusal(401, ErrorCode.UNAUTHENTICATED, "it was used already");
      case "/api/v1/auth/password":
        return message(200, ChangePasswordResponseSchema, { session: this.#session(true) });
      case "/api/v1/auth/logout":
        return message(200, LogoutResponseSchema, {});
      case "/api/v1/auth/me":
        return asked.proof
          ? message(200, GetCurrentAccountResponseSchema, {
              tenantName: "North plant",
              account: this.account,
              name: "Ana",
            })
          : refusal(401, ErrorCode.UNAUTHENTICATED, "log in first");
      default:
        return [404, {}, ""];
    }
  }

  /** The requests of a path until now. */
  asked(path: string): Asked[] {
    return this.requests.filter((asked) => asked.path === `/api/v1/auth/${path}`);
  }

  /** A client of a program, which is closed with the plant. */
  async client(login: Parameters<typeof connect>[1] = { token: "token of the line" }): Promise<Client> {
    const client = await soon(connect(this.address, login));
    this.#clients.push(client);
    return client;
  }

  /** The program of a driver, which is closed with the plant. */
  async driver(): Promise<Driver> {
    const driver = await soon(connectDriver(this.address, { token: "token of the oven" }));
    this.#clients.push(driver);
    return driver;
  }

  /** The next connection, before Hello. */
  nextLine(): Promise<Line> {
    return soon(this.#lines.next());
  }

  /** The next connection, with its session open, and its Hello. */
  async enter(): Promise<[Line, Hello]> {
    const line = await this.nextLine();
    const hello = await line.hello();
    line.welcome();
    return [line, hello];
  }

  /** The next connection of a driver, whose last message stored is this one. */
  async enterDriver(lastPublish: number): Promise<Line> {
    const line = await this.nextLine();
    await line.hello();
    line.welcome(10_000, lastPublish);
    return line;
  }

  /** Whether nobody connects for a while. */
  isLeftAlone(wait: number): Promise<boolean> {
    return this.#lines.isEmptyFor(wait);
  }

  /** Takes no more connections, and cuts those that there are. */
  pause(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }

  /** Stops it, and its clients. */
  stop(): void {
    for (const client of this.#clients) {
      client.close();
    }
    this.pause();
    for (const socket of this.#live.clients) {
      socket.terminate();
    }
  }
}

type Sent = MessageInitShape<typeof ServerMessageSchema>["message"] & {};
type Body = Request["body"];
type BodyOf<C extends Body["case"]> = Extract<Body, { case: C }>["value"];

/** A live connection, on the side of the server. */
export class Line {
  readonly headers: IncomingHttpHeaders;
  readonly #socket: WebSocket;
  /** `undefined` when the client left. */
  readonly #heard = new Queue<ClientMessage["message"] | undefined>();

  constructor(socket: WebSocket, headers: IncomingHttpHeaders) {
    this.#socket = socket;
    this.headers = headers;
    socket.on("message", (bytes: Buffer) => {
      this.#heard.add(fromBinary(ClientMessageSchema, new Uint8Array(bytes)).message);
    });
    socket.on("close", () => this.#heard.add(undefined));
    // A cut may be one.
    socket.on("error", () => {});
  }

  /** Cuts the connection without a word. */
  cut(): void {
    this.#socket.terminate();
  }

  /** Reads nothing more, as a server that is dead. */
  freeze(): void {
    this.#socket.pause();
  }

  say(message: Sent): void {
    this.#socket.send(toBinary(ServerMessageSchema, create(ServerMessageSchema, { message })));
  }

  hear(): Promise<ClientMessage["message"] | undefined> {
    return soon(this.#heard.next());
  }

  /** Whether the client says nothing for a while. */
  isSilent(wait: number): Promise<boolean> {
    return this.#heard.isEmptyFor(wait);
  }

  async hello(): Promise<Hello> {
    const heard = await this.hear();
    assert(heard?.case === "hello", `it is not Hello, but ${heard?.case}`);
    return heard.value;
  }

  welcome(pingIntervalMs = 10_000, lastPublish?: number): void {
    const limits = { maxMessageBytes: 4 * 1024 * 1024, pingIntervalMs };
    const last = lastPublish === undefined ? {} : { lastPublish: BigInt(lastPublish) };
    this.say({ case: "welcome", value: { limits, ...last } });
  }

  /** What a driver publishes next. */
  async publish(): Promise<Publish> {
    const heard = await this.hear();
    assert(heard?.case === "publish", `nothing was published, but ${heard?.case}`);
    return heard.value;
  }

  /** What a driver published with this number is stored. */
  publishStored(number: number, unknownVariables: bigint[] = []): void {
    this.say({ case: "stored", value: { number: BigInt(number), seq: 1n, unknownVariables } });
  }

  notStored(number: number, error: MessageInitShape<typeof ErrorSchema>): void {
    this.say({ case: "notStored", value: { number: BigInt(number), error } });
  }

  /** The next request, which is of this kind, and its number. */
  async asked<C extends NonNullable<Body["case"]>>(kind: C): Promise<[id: bigint, request: BodyOf<C>]> {
    const heard = await this.hear();
    assert(heard?.case === "request", `it is not a request, but ${heard?.case}`);
    const { requestId, body } = heard.value;
    assert.equal(body.case, kind);
    return [requestId, body.value as BodyOf<C>];
  }

  reply(requestId: bigint, result: MessageInitShape<typeof ReplySchema>["result"] & {}): void {
    this.say({ case: "reply", value: { requestId, result } });
  }

  refuse(requestId: bigint, code: ErrorCode, more: MessageInitShape<typeof ErrorSchema> = {}): void {
    this.reply(requestId, { case: "error", value: { code, message: "no", ...more } });
  }

  async unsubscribed(): Promise<number> {
    const [id, { subscription }] = await this.asked("unsubscribe");
    this.reply(id, { case: "unsubscribe", value: {} });
    return subscription;
  }

  /** Opens a subscription whose variables have these ids and values. */
  open(requestId: bigint, variables: readonly (readonly [id: number, data: number])[], afterSeq = 0): void {
    this.reply(requestId, {
      case: "subscribe",
      value: {
        variables: variables.map(([id, data]) => current(id, data)),
        afterSeq: BigInt(afterSeq),
      },
    });
  }

  stored(requestId: bigint, seq: number): void {
    this.reply(requestId, { case: "writeValues", value: { seq: BigInt(seq) } });
  }

  /** Changes of a subscription, as in latest mode or, with a batch, in every mode. */
  update(
    subscription: number,
    changes: readonly (readonly [id: number, data: number])[],
    batch?: { seq: number; more?: boolean },
  ): void {
    this.say({
      case: "update",
      value: {
        subscription,
        changes: changes.map(([id, data]) => ({ variable: BigInt(id), value: value(data) })),
        ...(batch && { batch: { seq: BigInt(batch.seq), more: batch.more ?? false, serverTimeUs: 1n } }),
      },
    });
  }

  goodbye(reason: GoodbyeReason, error?: MessageInitShape<typeof ErrorSchema>): void {
    this.say({ case: "goodbye", value: { reason, ...(error && { error }) } });
  }
}

export function value(data: number): MessageInitShape<typeof ValueSchema> {
  return {
    data: { data: { case: "intValue", value: BigInt(data) } },
    sourceTimeUs: 1_000_001n,
    quality: Quality.GOOD,
  };
}

export function current(id: number, data: number): MessageInitShape<typeof VariableResultSchema> {
  return { result: { case: "current", value: { variable: BigInt(id), value: value(data), seq: 1n } } };
}

export function missing(): MessageInitShape<typeof VariableResultSchema> {
  return { result: { case: "error", value: { code: ErrorCode.NOT_FOUND, message: "there is none" } } };
}
