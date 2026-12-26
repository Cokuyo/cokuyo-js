/**
 * The rest of what a server does: the tree of variables, users, roles, service accounts,
 * integrations, plant gateways and settings.
 *
 * Each service of the protocol is here, with its messages, and `Client.api` asks them:
 *
 * ```js
 * import { NamespaceService, VariableOrder } from "cokuyo/api";
 *
 * const tree = plant.api(NamespaceService);
 * const { ids, total } = await tree.findVariables({
 *   folder: { folder: { case: "path", value: "/north" } },
 *   recursive: true,
 *   text: "temperature",
 *   order: VariableOrder.TIME,
 * });
 * ```
 *
 * The messages are as the protocol has them: an id is a `bigint`, and a time is in
 * microseconds since 1970.
 *
 * @module
 */

/**
 * What a request or a part of it may be written as, such as
 * `Init<typeof AlarmDefinitionSchema>`. What is left out has its usual value.
 */
export type { MessageInitShape as Init } from "@bufbuild/protobuf";
export type { Api } from "./calls.js";
export * from "./generated/api.js";
