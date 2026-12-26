import type { ActiveAlarm, AlarmNews } from "./alarms.js";
import type { CommandNews } from "./commands.js";
import type { Alarms } from "./live/alarms.js";
import type { Every } from "./live/every.js";
import type { Feed } from "./live/feed.js";
import type { EveryNews, News } from "./values.js";

/**
 * What a program follows, until it is closed.
 *
 * It gives its news in a `for await`. The connection may be lost and come back many
 * times without any error there. It fails when there will be no more news: the
 * session ended, the server refused it, or every variable is lost. Leaving the
 * loop closes it.
 */
export class Following<T extends News | EveryNews | AlarmNews | CommandNews = News>
  implements AsyncIterableIterator<T, undefined>
{
  readonly #feed: Feed<T>;
  readonly #stop: () => void;

  /** @internal */
  constructor(feed: Feed<T>, stop: () => void) {
    this.#feed = feed;
    this.#stop = stop;
  }

  /**
   * Waits for the next news.
   *
   * To wait for something else too, keep the promise: the news that it gives are not
   * given again.
   */
  next(): Promise<IteratorResult<T, undefined>> {
    return this.#feed.next();
  }

  /** Stops following. A `for await` that waits for its news ends. */
  close(): void {
    this.#stop();
    this.#feed.close();
  }

  /** What a `for await` does when the program leaves it. */
  async return(): Promise<IteratorResult<T, undefined>> {
    this.close();
    return { done: true, value: undefined };
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}

/** Every change of some variables. It comes from `Client.followEvery`. */
export class FollowingEvery extends Following<EveryNews> {
  readonly #every: Every;

  /** @internal */
  constructor(every: Every, stop: () => void) {
    super(every.feed, stop);
    this.#every = every;
  }

  /**
   * The last batch that was given. A program that wants to go on after a restart
   * keeps it with its own data, once it has done its work with that batch, and gives
   * it as the `after` of `Client.followEvery`.
   */
  get lastSeq(): number {
    return this.#every.lastSeq;
  }
}

/** The alarms of a folder that are not normal. It comes from `Client.followAlarms`. */
export class FollowingAlarms extends Following<AlarmNews> {
  readonly #alarms: Alarms;

  /** @internal */
  constructor(alarms: Alarms, stop: () => void) {
    super(alarms.feed, stop);
    this.#alarms = alarms;
  }

  /**
   * The whole list, as the last news left it: first the alarms that nobody has
   * acknowledged, then the most urgent ones, and then the newest.
   */
  get list(): ActiveAlarm[] {
    return this.#alarms.list;
  }

  /** Whether the list was up to date at the last news. */
  get isCurrent(): boolean {
    return this.#alarms.isCurrent;
  }

  /** The longest that the plant lets an alarm be shelved for, in milliseconds. */
  get longestShelving(): number {
    return this.#alarms.longestShelving;
  }
}
