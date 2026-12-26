import { InvalidError } from "./errors.js";
import type { Arrived } from "./live/commands.js";
import type { Lost, Value, VariableRef } from "./values.js";

/** What `Driver.commands` gives. */
export type CommandNews = Command | Lost;

/**
 * A new value for the device. Answer it with {@link Command.applied} or
 * {@link Command.failed}, so that whoever wrote it knows.
 */
export class Command {
  readonly type = "command";
  /** The variable, as the program named it. */
  readonly name: VariableRef;
  readonly id: number;
  readonly value: Value;
  readonly #answer: (failure: string | undefined) => Promise<void>;
  #isAnswered = false;

  /** @internal */
  constructor({ name, id, value }: Arrived, answer: (failure: string | undefined) => Promise<void>) {
    this.name = name;
    this.id = id;
    this.value = value;
    this.#answer = answer;
  }

  /**
   * The device took it.
   *
   * @throws {CokuyoError} When the server could not be told in 10 seconds.
   */
  async applied(): Promise<void> {
    await this.#answerOnce(undefined);
  }

  /**
   * The device did not take it, for this reason, which whoever wrote it sees: a text or
   * what a `catch` gives.
   *
   * @throws {CokuyoError} When the server could not be told in 10 seconds.
   */
  async failed(why: unknown): Promise<void> {
    await this.#answerOnce(why instanceof Error ? why.message : String(why));
  }

  async #answerOnce(failure: string | undefined): Promise<void> {
    if (this.#isAnswered) {
      throw new InvalidError("this command was already answered");
    }
    this.#isAnswered = true;
    await this.#answer(failure);
  }
}
