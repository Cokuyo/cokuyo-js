import {
  create,
  type DescMessage,
  type DescMethodUnary,
  fromBinary,
  getOption,
  type Message,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";
import { type ReflectMessage, reflect } from "@bufbuild/protobuf/reflect";
import {
  explain,
  InvalidError,
  NoAnswerError,
  NotConnectedError,
  NotUnderstoodError,
  ServerError,
} from "./errors.js";
import { http } from "./generated/google/api/annotations_pb.js";
import { ErrorSchema } from "./generated/lirays/v1/error_pb.js";

const PROTOBUF = "application/x-protobuf";
const YAML = "application/yaml";
/** Such as the `{id}` of `/api/v1/users/{id}`. */
const IN_PATH = /\{(\w+)\}/g;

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
   * Sends a request, which goes in the path and the query or, when it changes something,
   * in the body. Without a token, a browser sends its session cookie by itself.
   */
  async send<I extends DescMessage, O extends DescMessage>(
    rpc: DescMethodUnary<I, O>,
    request: MessageInitShape<I>,
    token?: string,
  ): Promise<Answered<MessageShape<O>>> {
    const response = await this.#start(rpc, request, token, AbortSignal.timeout(PATIENCE));
    const body = await this.#connected(async () => new Uint8Array(await response.arrayBuffer()));
    const date = Date.parse(response.headers.get("date") ?? "");
    return {
      answer: readAnswer(rpc, response, body),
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
    const { pattern, body: inBody } = getOption(rpc, http);
    const { case: method, value: path } = pattern;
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
    const message = create(rpc.input, request);
    const inPath = [...path.matchAll(IN_PATH)].map(([, name]) => name);
    const parameters = new Parameters(rpc.input, message, (name) => inBody !== "*" || inPath.includes(name));
    const url = new URL(parameters.putInPath(path), this.server);
    if (inBody === "*") {
      headers["content-type"] = PROTOBUF;
      init.body = toBinary(rpc.input, message) as Uint8Array<ArrayBuffer>;
    } else {
      if (inBody !== "") {
        headers["content-type"] = YAML;
        init.body = parameters.take(inBody);
      }
      parameters.putInQuery(url.searchParams);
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

function readAnswer<O extends DescMessage>(
  rpc: DescMethodUnary<DescMessage, O>,
  response: Response,
  body: Uint8Array,
): MessageShape<O> {
  if (isMessage(response)) {
    return read(rpc.output, body);
  }
  const field = rpc.output.fields.find(({ name }) => name === getOption(rpc, http).responseBody);
  if (!field || !response.headers.get("content-type")?.startsWith(YAML)) {
    throw notMessage(response);
  }
  const answer = create(rpc.output);
  reflect(rpc.output, answer).set(field, new TextDecoder().decode(body));
  return answer;
}

function isMessage(response: Response): boolean {
  return response.headers.get("content-type")?.startsWith(PROTOBUF) ?? false;
}

function notMessage(response: Response): NotUnderstoodError {
  return new NotUnderstoodError(`HTTP ${response.status}, without a message of LiRAYS`);
}

/** The fields of a request that do not go in its body, each with its name. */
class Parameters {
  readonly #all: [name: string, value: string][] = [];

  constructor(schema: DescMessage, message: Message, isOne: (name: string) => boolean) {
    this.#add(reflect(schema, message), "", isOne);
  }

  /** One inside another has a dot, such as `folder.path`. */
  #add(message: ReflectMessage, before: string, isOne: (name: string) => boolean): void {
    for (const field of message.fields) {
      const name = `${before}${field.name}`;
      if (!message.isSet(field) || !isOne(name)) {
        continue;
      }
      const put = (value: unknown) => {
        const named = field.enum?.value[Number(value)]?.name;
        this.#all.push([name, named ?? String(value)]);
      };
      if (field.fieldKind === "message") {
        this.#add(message.get(field), `${name}.`, isOne);
      } else if (field.fieldKind === "list" && field.listKind !== "message") {
        for (const one of message.get(field)) {
          put(one);
        }
      } else if (field.fieldKind === "scalar" || field.fieldKind === "enum") {
        put(message.get(field));
      } else {
        throw new InvalidError(`${name} cannot go in a query`);
      }
    }
  }

  /** The value of a field, which goes nowhere else. */
  take(name: string): string {
    const position = this.#all.findIndex(([one]) => one === name);
    return position < 0 ? "" : (this.#all.splice(position, 1)[0]?.[1] ?? "");
  }

  /** The address of a request, such as that of `/api/v1/users/{id}`. */
  putInPath(path: string): string {
    return path.replace(IN_PATH, (_, name: string) => {
      const value = this.take(name);
      // Those with dots would be another path.
      if (["", ".", ".."].includes(value)) {
        throw new InvalidError(`${name} cannot be ${JSON.stringify(value)}`);
      }
      return encodeURIComponent(value);
    });
  }

  putInQuery(query: URLSearchParams): void {
    for (const [name, value] of this.#all) {
      query.append(name, value);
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
    ? `; a browser does not say more. This page is of ${page}: look at whether ${server.origin} opens in ` +
      "this browser without a warning, whether `http.allowed_sites` in the settings file of the server " +
      `has "${page}", and whether the browser asked to reach devices of the local network and was told no`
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
