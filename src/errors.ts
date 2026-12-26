import {
  type Error as WireError,
  ErrorCode as WireErrorCode,
  ErrorReason as WireErrorReason,
} from "./generated/cokuyo/v1/error_pb.js";
import type { VariableRef } from "./values.js";

/** The code of a refusal, such as `"PERMISSION_DENIED"`. */
export type ErrorCode = Exclude<keyof typeof WireErrorCode, "UNSPECIFIED">;

/**
 * What exactly is wrong, such as `"NAME_TAKEN"`, for a program that explains it in the
 * language of its user. The comment of each one is in `error.proto`.
 */
export type ErrorReason = Exclude<keyof typeof WireErrorReason, "UNSPECIFIED">;

/** Why something was not done. Every other error of the SDK is one of these. */
export class CokuyoError extends Error {
  override readonly name: string = "CokuyoError";
}

/** The server refused it. */
export class ServerError extends CokuyoError {
  override readonly name = "ServerError";

  /** What programs look at. */
  readonly code: ErrorCode;
  /** The explanation of the server, in English, for people. */
  readonly explanation: string;
  /**
   * The same in other languages, by their tag, such as `es`. Empty when the server only has
   * it in English.
   */
  readonly translations: Readonly<Record<string, string>>;
  /**
   * What exactly is wrong. `undefined` when the server gave no reason, or one that this
   * version does not know: a program shows the {@link explanation} then.
   */
  readonly reason: ErrorReason | undefined;
  /** What explains the reason, such as `most` with `"32"`. */
  readonly details: Readonly<Record<string, string>>;
  /**
   * What it is about, when it is about one thing: the id of a variable, a path,
   * which begins with `/`, or a field of the request.
   */
  readonly target: number | string | undefined;
  /**
   * Whether the same may simply be asked again. The SDK never does it by itself
   * with a write: another one may have followed it, and the old value would win.
   */
  readonly isRetryable: boolean;
  /** How many milliseconds to wait before that, when the server knows. */
  readonly retryAfter: number | undefined;
  /**
   * What is wrong with each item, by its position from 0, when several were asked
   * at once.
   */
  readonly items: readonly (readonly [position: number, error: ServerError])[];

  /** @internal */
  constructor(error: Pick<WireError, "code" | "message"> & Partial<WireError>) {
    // The protocol says so of a code that is newer than the client.
    const code = (WireErrorCode[error.code] ?? "UNSPECIFIED") as keyof typeof WireErrorCode;
    const known = code === "UNSPECIFIED" ? "INTERNAL" : code;
    const value = error.target?.value;
    const target = typeof value === "bigint" ? Number(value) : value;
    const items = (error.items ?? []).map(({ position, error }) => {
      const inside = error ?? { code: WireErrorCode.INTERNAL, message: "" };
      return [position, new ServerError(inside)] as const;
    });
    const about =
      target === undefined ? "" : `${typeof target === "number" ? `variable ${target}` : target}: `;
    const item = items[0] ? `; item ${items[0][0]}: ${items[0][1].message}` : "";
    super(`${about}${error.message} (${known})${item}`);
    this.code = known;
    this.explanation = error.message;
    this.translations = error.translations ?? {};
    const reason = WireErrorReason[error.reason ?? 0] as keyof typeof WireErrorReason | undefined;
    this.reason = reason === "UNSPECIFIED" ? undefined : reason;
    this.details = error.details ?? {};
    this.target = target;
    this.isRetryable = error.retryable ?? false;
    this.retryAfter = error.retryAfterMs;
    this.items = items;
  }
}

/** Some variables cannot be read or followed, so none is. */
export class VariablesError extends CokuyoError {
  override readonly name = "VariablesError";

  /** Each of those variables, as the program named it, and why. */
  readonly refused: readonly (readonly [name: VariableRef, error: ServerError])[];

  /** @internal */
  constructor(refused: readonly (readonly [VariableRef, ServerError])[]) {
    const which = refused.length === 1 ? "a variable is" : `${refused.length} variables are`;
    const [name, error] = refused[0] ?? [];
    super(`${which} refused: ${name}: ${error?.message}`);
    this.refused = refused;
  }
}

/** The server refused what was asked of some alarms. That of the others is done. */
export class AlarmsError extends CokuyoError {
  override readonly name = "AlarmsError";

  /** The id of each of those alarms, and why. */
  readonly refused: readonly (readonly [id: number, error: ServerError])[];

  /** @internal */
  constructor(refused: readonly (readonly [number, ServerError])[]) {
    const which = refused.length === 1 ? "an alarm is" : `${refused.length} alarms are`;
    const [id, error] = refused[0] ?? [];
    super(`${which} refused: ${id}: ${error?.message}`);
    this.refused = refused;
  }
}

/**
 * The write, what a driver published or what was asked of some alarms was sent, and no answer came in time: it
 * may be done or not. Look at the variable, or at the machine, before writing again.
 */
export class WriteUnknownError extends CokuyoError {
  override readonly name = "WriteUnknownError";

  /** @internal */
  constructor(options?: ErrorOptions) {
    super("nobody knows whether it was done: no answer came in time", options);
  }
}

/** It could not be asked, so it was not done, as when the network is down. */
export class NotConnectedError extends CokuyoError {
  override readonly name = "NotConnectedError";

  /** @internal */
  constructor(why: string, options?: ErrorOptions) {
    super(`there is no connection with the server: ${why}`, options);
  }
}

/** The server did not answer in time something that changes nothing. */
export class NoAnswerError extends CokuyoError {
  override readonly name = "NoAnswerError";

  /** @internal */
  constructor() {
    super("the server did not answer in time");
  }
}

/** The session ended, and the program has to connect again. */
export class SessionEndedError extends CokuyoError {
  override readonly name = "SessionEndedError";

  /** The answer of the server. */
  readonly error: ServerError;

  /** @internal */
  constructor(error: ServerError) {
    super(`the session ended: ${error.message}`);
    this.error = error;
  }
}

/**
 * Another program connected with the token of the same driver, which has one at a time. This
 * one does not connect again: they would take the place of each other for ever.
 */
export class ReplacedError extends CokuyoError {
  override readonly name = "ReplacedError";

  /** @internal */
  constructor() {
    super("another program connected with the same token, and took the place of this one");
  }
}

/** The program asked for something that cannot be. */
export class InvalidError extends CokuyoError {
  override readonly name = "InvalidError";
}

/** What answers is not a Cokuyo server, or is one that is too new. */
export class NotUnderstoodError extends CokuyoError {
  override readonly name = "NotUnderstoodError";

  /** @internal */
  constructor(why: string, options?: ErrorOptions) {
    super(`the answer of the server cannot be understood: ${why}`, options);
  }
}

/**
 * None of the variables is followed any more: they were removed, or the account
 * may no longer view them.
 */
export class NothingLeftError extends CokuyoError {
  override readonly name = "NothingLeftError";

  /** @internal */
  constructor() {
    super("there is nothing left to follow");
  }
}

/** The program closed the client. */
export class ClosedError extends CokuyoError {
  override readonly name = "ClosedError";

  /** @internal */
  constructor() {
    super("the client is closed");
  }
}

/** Whether the server refused the token, and not something in the request, such as
 * the old password. */
export function isOfTheToken(error: unknown): error is ServerError {
  return error instanceof ServerError && error.code === "UNAUTHENTICATED" && error.target === undefined;
}

/** What an error says, with its causes: the first one rarely says much. */
export function explain(error: unknown): string {
  const texts: string[] = [];
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const text = cause.message || ("code" in cause ? String(cause.code) : cause.name);
    if (!texts.some((said) => said.includes(text))) {
      texts.push(text);
    }
  }
  return texts.join(": ") || String(error);
}
