import { InvalidError } from "./errors.js";
import { type VariableRef, variables } from "./values.js";

/** The variables to follow. Following nothing would wait for ever. */
export function some(named: VariableRef | Iterable<VariableRef>): VariableRef[] {
  const names = variables(named);
  if (names.length === 0) {
    throw new InvalidError("there is nothing to follow");
  }
  return names;
}

export function checkWait(name: string, milliseconds: number): void {
  if (!(typeof milliseconds === "number" && milliseconds >= 0)) {
    throw new InvalidError(`${name} is a number of milliseconds, not ${milliseconds}`);
  }
}

/** The time of a value, as the protocol has it. */
export function microseconds(time: Date): bigint {
  if (Number.isNaN(time.getTime())) {
    throw new InvalidError("the time of the value is not valid");
  }
  return BigInt(time.getTime()) * 1000n;
}
