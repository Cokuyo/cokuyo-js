// What happened in the plant.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { AlarmPriority } from "../dist/generated/cokuyo/v1/alarm_pb.js";
import { ErrorCode } from "../dist/generated/cokuyo/v1/error_pb.js";
import {
  EventAuthorKind,
  EventCategory,
  EventChainProblemKind,
  EventJournal,
  EventPlace,
  ListEventAuthorsResponseSchema,
  ReadEventsResponseSchema,
  VerifyEventsResponseSchema,
} from "../dist/generated/cokuyo/v1/events_pb.js";
import { InvalidError, ServerError } from "../dist/index.js";
import { type Asked, message, Plant, refusal, soon } from "./plant.ts";

const url = ({ path }: Asked) => new URL(path, "http://plant");
const query = (asked: Asked) =>
  [...url(asked).searchParams].sort((one, other) => (one.join() < other.join() ? -1 : 1));

/** What was asked of the events. */
const asked = (plant: Plant) => plant.requests.filter(({ path }) => path.startsWith("/api/v1/events"));

const numbered = (number: bigint) => ({ kind: "login", number });

test("a search says what it wants and reads who did what", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () =>
    message(200, ReadEventsResponseSchema, {
      events: [
        {
          category: EventCategory.ACTION,
          kind: "write",
          timeUs: 2_000_000n,
          author: { kind: EventAuthorKind.USER, id: 4n, name: "Ana", place: EventPlace.WEB },
          path: "/north/speed",
          variable: 7n,
          priority: AlarmPriority.UNSPECIFIED,
          before: "20.5",
          after: "9007199254740993",
          details: '{"name":"x"}',
          refused: ErrorCode.PERMISSION_DENIED,
          times: 2,
          seq: 11n,
          journal: EventJournal.AUDIT,
          number: 9n,
          hash: "ab",
        },
      ],
    });
  const found = await soon(
    client.events({
      from: "2026-12-01",
      to: new Date("2026-12-19T04:30:00Z"),
      timeZone: "America/Bogota",
      categories: ["alarm", "action"],
      kinds: new Set(["write"]),
      path: "/north",
      minPriority: "high",
      account: 4,
      integration: 3,
      oldestFirst: true,
      limit: 5,
    }),
  );
  assert.deepEqual(found, [
    {
      category: "action",
      kind: "write",
      time: new Date(2_000),
      happened: undefined,
      author: {
        kind: "user",
        id: 4,
        name: "Ana",
        place: "web",
        address: undefined,
        placeId: undefined,
        placeName: undefined,
      },
      path: "/north/speed",
      variable: 7,
      folder: undefined,
      alarm: undefined,
      priority: undefined,
      message: undefined,
      automatic: undefined,
      object: undefined,
      before: 20.5,
      after: 9007199254740993n,
      details: { name: "x" },
      refused: "PERMISSION_DENIED",
      times: 2,
      failure: undefined,
      seq: 11,
      journal: "audit",
      number: 9,
      hash: "ab",
    },
  ]);
  assert.deepEqual(query(asked(plant)[0] as Asked), [
    ["account", "4"],
    ["categories", "EVENT_CATEGORY_ACTION"],
    ["categories", "EVENT_CATEGORY_ALARM"],
    ["from", "2026-12-01"],
    ["integration", "3"],
    ["kinds", "write"],
    ["min_priority", "ALARM_PRIORITY_HIGH"],
    ["order", "EVENT_ORDER_OLDEST_FIRST"],
    ["page_size", "5"],
    ["path", "/north"],
    ["time_zone", "America/Bogota"],
    ["to", "2026-12-19T04:30:00.000Z"],
  ]);
});

test("a page without events is not the end", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = (asked) => {
    const cursor = url(asked).searchParams.get("cursor");
    const events = cursor === "a" ? [] : cursor === "b" ? [numbered(1n)] : [numbered(3n), numbered(2n)];
    const nextCursor = cursor === "a" ? "b" : cursor === "b" ? "" : "a";
    return message(200, ReadEventsResponseSchema, { events, nextCursor });
  };
  const all = await soon(client.events());
  assert.deepEqual(
    all.map(({ number }) => number),
    [3, 2, 1],
  );
  assert.equal(asked(plant).length, 3);
  assert.equal((await soon(client.events({ limit: 2 }))).length, 2);
  assert.equal(asked(plant).length, 4, "it asks no more than it needs");
  const lengths: number[] = [];
  for await (const page of client.eventPages()) {
    lengths.push(page.length);
  }
  assert.deepEqual(lengths, [2, 0, 1]);
});

test("the events come as a file", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () => [200, { "content-type": "text/csv" }, Readable.from(["time,kind\n"])];
  const file = await soon(client.downloadEvents({ kinds: ["login"], format: "parquet" }));
  assert.equal(await new Response(file).text(), "time,kind\n");
  assert.deepEqual(query(asked(plant)[0] as Asked), [
    ["format", "HISTORY_FORMAT_PARQUET"],
    ["kinds", "login"],
  ]);
});

test("a chain is checked part by part to its end", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = (asked) => {
    const isSecond = url(asked).searchParams.get("after") === "5_ab";
    return message(200, VerifyEventsResponseSchema, {
      after: isSecond ? "5_ab" : "0_00",
      entries: isSecond ? 2n : 5n,
      last: isSecond ? "7_cd" : "5_ab",
      lastUs: 1_000_000n,
      complete: isSecond,
    });
  };
  assert.deepEqual(await soon(client.verifyEvents()), {
    since: "0_00",
    entries: 7,
    last: "7_cd",
    lastTime: new Date(1_000),
    problem: undefined,
  });
  plant.answer = () =>
    message(200, VerifyEventsResponseSchema, {
      problem: { kind: EventChainProblemKind.CHANGED, first: 4n, last: 4n, message: "changed" },
    });
  const { problem } = await soon(client.verifyEvents("operation", "3_ab"));
  assert.deepEqual(problem, { kind: "changed", first: 4, last: 4, message: "changed" });
  assert.deepEqual(query(asked(plant)[2] as Asked), [
    ["after", "3_ab"],
    ["journal", "EVENT_JOURNAL_OPERATION"],
  ]);
});

test("what is wrong is said before asking", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  for (const wrong of [{ limit: 0 }, { categories: ["weather"] }, { minPriority: "HIGH" }]) {
    await assert.rejects(client.events(wrong as never), InvalidError);
  }
  await assert.rejects(client.verifyEvents("both" as never), InvalidError);
  assert.equal(asked(plant).length, 0);
  plant.answer = () => refusal(403, ErrorCode.PERMISSION_DENIED, "no");
  await assert.rejects(client.events({ categories: ["access"] }), ServerError);
});

test("who can be looked for is asked once", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () =>
    message(200, ListEventAuthorsResponseSchema, {
      authors: [{ kind: EventAuthorKind.SCREEN, id: 7n, name: "Room 1" }],
    });
  const [author, ...others] = await soon(client.eventAuthors());
  assert.deepEqual(others, []);
  assert.deepEqual([author?.kind, author?.id, author?.name], ["screen", 7, "Room 1"]);
  assert.deepEqual(
    asked(plant).map(({ path }) => path),
    ["/api/v1/events/authors"],
  );
});
