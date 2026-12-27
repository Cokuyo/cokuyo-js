import type { DescMessage, DescMethodUnary, MessageInitShape, MessageShape } from "@bufbuild/protobuf";
import { InvalidError, isOfTheToken, NotUnderstoodError, ServerError, SessionEndedError } from "./errors.js";
import {
  AuthService,
  type GetCurrentAccountResponse,
  type Session,
} from "./generated/lirays/v1/auth_service_pb.js";
import { ErrorCode } from "./generated/lirays/v1/error_pb.js";
import { ClientKind } from "./generated/lirays/v1/live_pb.js";
import type { Http } from "./rest.js";

const AUTH = AuthService.method;

/** How long before it ends an access token is changed for another, at most. */
const MARGIN = 60_000;

/**
 * How a program or a person logs in:
 *
 * - `{ token }`, of a service account, as programs do.
 * - `{ email, password }`, of a person. In a browser, the session is then in a
 *   cookie that no code can read, and the pages of the server share it. When the server
 *   refuses it with the reason `"SECOND_FACTOR_NEEDED"`, it also needs the `code` that their
 *   authenticator app shows now, or one of their recovery codes.
 * - `"session"`, only in a browser: with that cookie, which an earlier login left.
 */
export type Login =
  | { readonly token: string }
  | { readonly email: string; readonly password: string; readonly code?: string }
  | "session";

/** How the program of an External driver logs in: with the token of the driver. */
export interface DriverLogin {
  readonly driver: string;
}

/** What proves who asks. */
export interface Token {
  /** `undefined` when it is the cookie of the browser. */
  readonly secret: string | undefined;
  /** When to change it for another, before it ends, as `Date.now()` says it. */
  readonly renewAt: number;
}

const COOKIE: Token = { secret: undefined, renewAt: Number.POSITIVE_INFINITY };

/** Who is logged in at a server. */
export class Auth {
  readonly http: Http;
  readonly kind: ClientKind;
  readonly #login: Login | DriverLogin;
  #token: Token | undefined;
  /** What gives a person the next session. It works only once. */
  #refreshToken = "";
  /** The next token, while it is asked for, so that it is asked for only once. */
  #next: Promise<Token> | undefined;
  /**
   * A change of the password, which ends the session and gives another one. What is asked
   * meanwhile waits for it.
   */
  #changing: Promise<void> | undefined;
  /** How many times the password was changed. */
  #changes = 0;
  /** Whose the cookie was at the beginning. */
  #owner: GetCurrentAccountResponse | undefined;

  private constructor(http: Http, login: Login | DriverLogin) {
    const isPerson = login === "session" || "email" in login;
    if (login === "session" && !isBrowser()) {
      throw new InvalidError(
        "only a browser keeps a session: log in with a token, or with an email and a password",
      );
    }
    this.http = http;
    this.#login = login;
    this.kind = isPerson && isBrowser() ? ClientKind.WEB : ClientKind.SDK;
  }

  static async logIn(http: Http, login: Login | DriverLogin): Promise<Auth> {
    const auth = new Auth(http, login);
    if (login !== "session" && "email" in login) {
      const { email, password, code = "" } = login;
      const request = { email, password, code, client: auth.kind };
      const { answer, serverTime } = await http.send(AUTH.login, request);
      auth.#keep(answer.session, serverTime);
      if (!auth.#hasCookie) {
        return auth;
      }
    }
    await auth.token();
    return auth;
  }

  get #hasCookie(): boolean {
    return this.kind === ClientKind.WEB;
  }

  /** A token that is good, which is another one when the server refused `refused`. */
  async token(refused?: Token): Promise<Token> {
    await this.#changing?.catch(() => undefined);
    if (this.#hasCookie) {
      await this.#checkOwner();
      return COOKIE;
    }
    const token = this.#token;
    if (token && token.secret !== refused?.secret && Date.now() < token.renewAt) {
      return token;
    }
    this.#next ??= this.#askForNext().finally(() => {
      this.#next = undefined;
    });
    return this.#next;
  }

  async #askForNext(): Promise<Token> {
    // If no other is given, this one is not tried again.
    this.#token = undefined;
    if (this.#login !== "session" && "token" in this.#login) {
      const request = { token: this.#login.token, client: this.kind };
      const { answer, serverTime } = await this.http.send(AUTH.loginService, request);
      return this.#keep(answer.session, serverTime);
    }
    if (this.#login !== "session" && "driver" in this.#login) {
      const request = { token: this.#login.driver, client: this.kind };
      const { answer, serverTime } = await this.http.send(AUTH.loginDriver, request);
      return this.#keep(answer.session, serverTime);
    }
    if (!this.#refreshToken) {
      throw ended("there is no session: nobody logged in, or they logged out");
    }
    try {
      const request = { refreshToken: this.#refreshToken };
      const { answer, serverTime } = await this.http.send(AUTH.refreshLogin, request);
      return this.#keep(answer.session, serverTime);
    } catch (error) {
      throw isOfTheToken(error) ? new SessionEndedError(error) : error;
    }
  }

  #keep(session: Session | undefined, serverTime: number): Token {
    if (this.#hasCookie) {
      return COOKIE;
    }
    if (!session?.accessToken) {
      throw new NotUnderstoodError("it has no session");
    }
    const left = Math.max(Number(session.expiresUs) / 1000 - serverTime, 0);
    this.#refreshToken = session.refreshToken;
    this.#token = {
      secret: session.accessToken,
      renewAt: Date.now() + left - Math.min(MARGIN, left / 3),
    };
    return this.#token;
  }

  /**
   * The pages of a server share the cookie, so another one may have logged out, or
   * logged in as somebody else. What this one was doing is not done as them.
   */
  async #checkOwner(): Promise<void> {
    const now = await this.account();
    this.#owner ??= now;
    if (now.account !== this.#owner.account || now.tenantName !== this.#owner.tenantName) {
      throw ended("somebody else logged in with this browser");
    }
  }

  /** Asks something as whoever is logged in. */
  async ask<I extends DescMessage, O extends DescMessage>(
    rpc: DescMethodUnary<I, O>,
    request: MessageInitShape<I>,
  ): Promise<MessageShape<O>> {
    return this.#asWhoeverIsLoggedIn(async (token) => {
      const { answer } = await this.http.send(rpc, request, token);
      return answer;
    });
  }

  /** Asks for a file as whoever is logged in. */
  async download<I extends DescMessage>(
    rpc: DescMethodUnary<I>,
    request: MessageInitShape<I>,
  ): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    return this.#asWhoeverIsLoggedIn((token) => this.http.download(rpc, request, token));
  }

  async account(): Promise<GetCurrentAccountResponse> {
    return this.ask(AUTH.getCurrentAccount, {});
  }

  async changePassword(oldPassword: string, password: string): Promise<void> {
    await this.#asWhoeverIsLoggedIn((token) => {
      this.#changing = this.#changePassword(oldPassword, password, token).finally(() => {
        this.#changing = undefined;
      });
      return this.#changing;
    });
  }

  async #changePassword(old: string, password: string, token: string | undefined): Promise<void> {
    const request = { oldPassword: old, password };
    const { answer, serverTime } = await this.http.send(AUTH.changePassword, request, token);
    // One that was being asked for is of a session that has just ended.
    await this.#next?.catch(() => undefined);
    this.#keep(answer.session, serverTime);
    this.#changes += 1;
  }

  /** Logs out, also when the session had already ended. */
  async logOut(): Promise<void> {
    try {
      await this.#asWhoeverIsLoggedIn((token) => this.http.send(AUTH.logout, {}, token));
    } catch (error) {
      if (!(error instanceof SessionEndedError) && !isOfTheToken(error)) {
        throw error;
      }
    }
  }

  async #asWhoeverIsLoggedIn<T>(ask: (token: string | undefined) => Promise<T>): Promise<T> {
    const changes = this.#changes;
    const token = this.#hasCookie ? COOKIE : await this.token();
    try {
      return await ask(token.secret);
    } catch (error) {
      if (!isOfTheToken(error)) {
        throw error;
      }
      await this.#changing?.catch(() => undefined);
      if (this.#hasCookie && this.#changes === changes) {
        throw new SessionEndedError(error);
      }
      // It was not done, so it may be asked again.
      const another = await this.token(token);
      return await ask(another.secret);
    }
  }
}

function ended(why: string): SessionEndedError {
  return new SessionEndedError(new ServerError({ code: ErrorCode.UNAUTHENTICATED, message: why }));
}

/** Whether it runs in a page, or in a worker of one. */
export function isBrowser(): boolean {
  return "document" in globalThis || "WorkerGlobalScope" in globalThis;
}
