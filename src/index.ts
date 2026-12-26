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
 * - {@link Client.followAlarms} gives the alarms that need attention, and
 *   {@link Client.acknowledge} says that somebody takes care of them.
 * - {@link connectDriver} is for a program that connects a machine or a system of your own.
 * - {@link Client.api} has the rest: the tree of variables, users, roles and settings.
 *
 * @module
 */

export type {
  ActiveAlarm,
  AlarmAcknowledgement,
  AlarmActivation,
  AlarmNews,
  AlarmOutOfService,
  AlarmShelving,
  SeenAlarm,
} from "./alarms.js";
export type { Login } from "./auth.js";
export type { Api } from "./calls.js";
export {
  type Account,
  type AccountRole,
  type AcknowledgeOptions,
  apiWithoutLogin,
  type Client,
  type ConnectOptions,
  type CurrentScreen,
  connect,
  type FollowAlarmsOptions,
  type FollowEveryOptions,
  type FollowOptions,
  type LinkedProvider,
  type LoginWays,
  type OutOfServiceOptions,
  type Patience,
  type Preferences,
  type ShelveOptions,
  type TenantAction,
  type WriteOptions,
} from "./client.js";
export type { Command, CommandNews } from "./commands.js";
export {
  connectDriver,
  type Driver,
  type DriverOptions,
  type PublishOptions,
  type QualityOptions,
} from "./driver.js";
export {
  AlarmsError,
  ClosedError,
  CokuyoError,
  type ErrorCode,
  type ErrorReason,
  InvalidError,
  NoAnswerError,
  NotConnectedError,
  NothingLeftError,
  NotUnderstoodError,
  ReplacedError,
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
export type { Following, FollowingAlarms, FollowingEvery } from "./following.js";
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
