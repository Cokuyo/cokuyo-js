import type { DescMessage, DescMethodUnary, MessageInitShape, MessageShape } from "@bufbuild/protobuf";
import type { GenService, GenServiceMethods } from "@bufbuild/protobuf/codegenv2";
import type { Auth } from "./auth.js";

/** The calls of a service, each with its request and its answer. */
export type Api<S> =
  S extends GenService<infer Methods>
    ? {
        readonly [Name in keyof Methods]: Methods[Name] extends {
          readonly input: infer I extends DescMessage;
          readonly output: infer O extends DescMessage;
        }
          ? (request: MessageInitShape<I>) => Promise<MessageShape<O>>
          : never;
      }
    : never;

/** @internal */
export function api<Methods extends GenServiceMethods>(
  ask: Auth["ask"],
  service: GenService<Methods>,
): Api<GenService<Methods>> {
  const calls = service.methods.map((method) => {
    const call = (request: MessageInitShape<DescMessage>) => ask(method as DescMethodUnary, request);
    return [method.localName, call];
  });
  return Object.fromEntries(calls);
}
