/**
 * Client of the Cokuyo SCADA platform.
 *
 * A program connects once, and the SDK takes care of the cuts of the network: it
 * connects again, follows the same variables and catches up.
 *
 * - {@link Client.follow} gives the last value of each variable, as screens need.
 * - {@link Client.followEvery} gives every change, in order, as programs that count
 *   or copy need.
 * - {@link Client.read} and {@link Client.write} do it once.
 * - {@link Client.history} gives what they had in the past, for a chart or a report.
 * - {@link Client.events} searches what happened: alarms, what the server did, and who
 *   changed what.
 *
 * @module
 */

export type { Login } from "./auth.js";
export {
  type Account,
  type Client,
  type ConnectOptions,
  connect,
  type FollowEveryOptions,
  type FollowOptions,
  type Patience,
  type WriteOptions,
} from "./client.js";
export {
  ClosedError,
  CokuyoError,
  type ErrorCode,
  InvalidError,
  NoAnswerError,
  NotConnectedError,
  NothingLeftError,
  NotUnderstoodError,
  ServerError,
  SessionEndedError,
  VariablesError,
  WriteUnknownError,
} from "./errors.js";
export type {
  AlarmPriority,
  ChainProblem,
  DownloadEventsOptions,
  EventAuthor,
  EventCategory,
  EventFilter,
  EventJournal,
  EventObject,
  EventPagesOptions,
  EventsOptions,
  PlantEvent,
  Verified,
} from "./events.js";
export type { Following, FollowingEvery } from "./following.js";
export type {
  DownloadOptions,
  HistoryGap,
  HistoryInterval,
  HistoryOptions,
  HistoryRange,
  HistorySeries,
  Moment,
  Past,
} from "./history.js";
export type { Connection } from "./live/live.js";
export type {
  Batch,
  Change,
  Data,
  DataType,
  EveryNews,
  Gap,
  Lost,
  News,
  Quality,
  Reading,
  Reason,
  Start,
  Stored,
  Update,
  Value,
  VariableRef,
} from "./values.js";
