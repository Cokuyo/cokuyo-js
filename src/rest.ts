import {
  create,
  type DescField,
  type DescMessage,
  type DescMethodUnary,
  fromBinary,
  getOption,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";
import { reflect } from "@bufbuild/protobuf/reflect";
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
   * Sends a request, which goes in the query or, when it changes something, in the
   * body. Without a token, a browser sends its session cookie by itself.
   */
  async send<I extends DescMessage, O extends DescMessage>(
    rpc: DescMethodUnary<I, O>,
    request: MessageInitShape<I>,
    token?: string,
  ): Promise<Answered<MessageShape<O>>> {
    const response = await this.#start(rpc, request, token, AbortSignal.timeout(PATIENCE));
    const body = await this.#connected(async () => new Uint8Array(await response.arrayBuffer()));
    if (!isMessage(response)) {
      throw notMessage(response);
    }
    const date = Date.parse(response.headers.get("date") ?? "");
    return {
      answer: read(rpc.output, body),
      serverTime: Number.isNaN(date) ? Date.now() : date,
    };
  }

  /** Asks for a file, which fails while it is read when it is cut. */
  async download<I extends DescMessage>(
    rpc: DescMethodUnary<I>,
    request: MessageInitShape<I>,
    token?: string,
  ): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    const stop = new AbortController();
    // It may take long, but not say nothing for long.
    const patiently = async <T>(action: Promise<T>): Promise<T> => {
      const silence = () => stop.abort(new DOMException("it says nothing", "TimeoutError"));
      const timer = setTimeout(silence, PATIENCE);
      return action.finally(() => clearTimeout(timer));
    };
    const response = await patiently(this.#start(rpc, request, token, stop.signal));
    const isPage = response.headers.get("content-type")?.startsWith("text/html");
    if (isPage || isMessage(response) || !response.body) {
      stop.abort();
      throw new NotUnderstoodError(`HTTP ${response.status}, without a file`);
    }
    const reader = response.body.getReader();
    return new ReadableStream({
      pull: async (file) => {
        const { done, value } = await this.#connected(() => patiently(reader.read()));
        if (done) {
          file.close();
        } else {
          file.enqueue(value);
        }
      },
      cancel: (why) => reader.cancel(why),
    });
  }

  /** Sends a request, and waits until its answer starts. It is not a refusal. */
  async #start<I extends DescMessage>(
    rpc: DescMethodUnary<I>,
    request: MessageInitShape<I>,
    token: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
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
      signal,
    };
    const url = new URL(path, this.server);
    const message = create(rpc.input, request);
    if (method === "get") {
      putInQuery(url.searchParams, rpc.input, message);
    } else {
      headers["content-type"] = PROTOBUF;
      init.body = toBinary(rpc.input, message) as Uint8Array<ArrayBuffer>;
    }
    const response = await this.#connected(() => fetch(url, init));
    if (response.ok) {
      return response;
    }
    const body = await this.#connected(() => response.arrayBuffer());
    throw isMessage(response)
      ? new ServerError(read(ErrorSchema, new Uint8Array(body)))
      : notMessage(response);
  }

  /** Does something with the network, with the error that it has when it fails. */
  async #connected<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new NoAnswerError();
      }
      throw notConnected(this.server, explain(error), error);
    }
  }
}

function isMessage(response: Response): boolean {
  return response.headers.get("content-type")?.startsWith(PROTOBUF) ?? false;
}

function notMessage(response: Response): NotUnderstoodError {
  return new NotUnderstoodError(`HTTP ${response.status}, without a message of Cokuyo`);
}

/** Puts a request in the query, each field with its name. */
function putInQuery<I extends DescMessage>(
  query: URLSearchParams,
  schema: I,
  message: MessageShape<I>,
): void {
  const reflected = reflect(schema, message);
  const put = (field: DescField, value: unknown) => {
    const name = field.enum?.value[Number(value)]?.name;
    query.append(field.name, name ?? String(value));
  };
  for (const field of reflected.fields) {
    if (!reflected.isSet(field)) {
      continue;
    }
    if (field.fieldKind === "list" && field.listKind !== "message") {
      for (const one of reflected.get(field)) {
        put(field, one);
      }
    } else if (field.fieldKind === "scalar" || field.fieldKind === "enum") {
      put(field, reflected.get(field));
    } else {
      throw new InvalidError(`${field.name} cannot go in a query`);
    }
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
