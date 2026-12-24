import {
  create,
  type DescMessage,
  type DescMethodUnary,
  fromBinary,
  getOption,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";
import {
  explain,
  InvalidError,
  NoAnswerError,
  NotConnectedError,
  NotUnderstoodError,
  ServerError,
} from "./errors.js";
import { ErrorSchema } from "./generated/cokuyo/v1/error_pb.js";
import { http } from "./generated/google/api/annotations_pb.js";

const PROTOBUF = "application/x-protobuf";

/** How long to wait for an answer, in milliseconds. */
const PATIENCE = 30_000;

/** What the server answered, and its clock then, in milliseconds since 1970. */
export interface Answered<T> {
  readonly answer: T;
  readonly serverTime: number;
}

/** The request channel: one answer for each request, over HTTP. */
export class Http {
  readonly server: URL;

  constructor(server: URL) {
    this.server = server;
  }

  /**
   * Sends a request, of which all goes in the body. Without a token, a browser
   * sends its session cookie by itself.
   */
  async send<I extends DescMessage, O extends DescMessage>(
    rpc: DescMethodUnary<I, O>,
    request: MessageInitShape<I>,
    token?: string,
  ): Promise<Answered<MessageShape<O>>> {
    const { case: method, value: path } = getOption(rpc, http).pattern;
    if (typeof path !== "string" || method === undefined) {
      throw new InvalidError(`${rpc.name} has no address`);
    }
    const headers: Record<string, string> = { accept: PROTOBUF };
    if (token !== undefined) {
      headers.authorization = `Bearer ${token}`;
    }
    const init: RequestInit = {
      method: method.toUpperCase(),
      headers,
      // A token goes only to the server it is of.
      redirect: "manual",
      signal: AbortSignal.timeout(PATIENCE),
    };
    if (method !== "get") {
      headers["content-type"] = PROTOBUF;
      init.body = toBinary(rpc.input, create(rpc.input, request)) as Uint8Array<ArrayBuffer>;
    }

    let response: Response;
    let body: Uint8Array;
    try {
      response = await fetch(new URL(path, this.server), init);
      body = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new NoAnswerError();
      }
      throw notConnected(this.server, explain(error), error);
    }

    const isMessage = response.headers.get("content-type")?.startsWith(PROTOBUF);
    if (!isMessage) {
      throw new NotUnderstoodError(`HTTP ${response.status}, without a message of Cokuyo`);
    }
    if (!response.ok) {
      throw new ServerError(read(ErrorSchema, body));
    }
    const date = Date.parse(response.headers.get("date") ?? "");
    return {
      answer: read(rpc.output, body),
      serverTime: Number.isNaN(date) ? Date.now() : date,
    };
  }
}

/** Reads a message of the server. */
export function read<T extends DescMessage>(schema: T, bytes: Uint8Array): MessageShape<T> {
  try {
    return fromBinary(schema, bytes);
  } catch (error) {
    throw new NotUnderstoodError(explain(error), { cause: error });
  }
}

/**
 * A browser does not say why it could not connect, so this tells the reason that
 * it hides best.
 */
export function notConnected(server: URL, why: string, cause?: unknown): NotConnectedError {
  const page = globalThis.location?.origin;
  const isOther = page !== undefined && page !== server.origin;
  const hint = isOther
    ? `; in a browser, only the pages of ${server.origin} can, and this one is of ${page}`
    : "";
  return new NotConnectedError(`${why}${hint}`, { cause });
}

/**
 * The address of a server, as people write it. Without `https://`, it is
 * understood.
 */
export function serverUrl(address: string): URL {
  const wrong = (why: string) => new InvalidError(`the address ${JSON.stringify(address)} ${why}`);
  const text = address.includes("://") ? address : `https://${address}`;
  if (!URL.canParse(text)) {
    throw wrong("is wrong");
  }
  const url = new URL(text);
  const isThisMachine = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && !isThisMachine) {
    throw wrong("must be https, so that nobody on the way reads the token");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw wrong("must be https");
  }
  if (url.href !== `${url.origin}/`) {
    throw wrong("must have only the name of the server, and its port");
  }
  return url;
}
