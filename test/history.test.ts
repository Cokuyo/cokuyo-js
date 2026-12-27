// What variables had in the past.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ErrorCode } from "../dist/generated/lirays/v1/error_pb.js";
import { ReadHistoryResponseSchema } from "../dist/generated/lirays/v1/history_pb.js";
import { Quality, Reason, type ValueSchema } from "../dist/generated/lirays/v1/values_pb.js";
import { InvalidError, NotConnectedError, NotUnderstoodError, ServerError } from "../dist/index.js";
import { type Answer, type Asked, message, Plant, refusal, sleep, soon } from "./plant.ts";

const url = ({ path }: Asked) => new URL(path, "http://plant");
const query = (asked: Asked) => [...url(asked).searchParams].sort(([one], [other]) => (one < other ? -1 : 1));

/** What was asked of the history. */
const asked = (plant: Plant) => plant.requests.filter(({ path }) => path.startsWith("/api/v1/history"));

const float = (value: number): MessageInitShape<typeof ValueSchema>["data"] => ({
  data: { case: "floatValue", value },
});

const value = (data: number, sourceTimeUs: bigint) => ({
  data: float(data),
  sourceTimeUs,
  quality: Quality.GOOD,
});

test("a range is cut into intervals", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () =>
    message(200, ReadHistoryResponseSchema, {
      series: [
        {
          variable: 7n,
          path: "/north/speed",
          intervals: [
            {
              startUs: 1_000_000n,
              endUs: 3_000_000n,
              changes: 4n,
              valuedUs: 2_000_000n,
              goodUs: 500n,
              average: 1.5,
              max: float(2),
              last: float(1),
              lastQuality: Quality.BAD,
              lastReason: Reason.STALE,
            },
          ],
        },
      ],
      interval: "1d",
      sinceUs: 1_000_000n,
      gaps: [{ fromUs: 0n, toUs: 1_000n }],
      toUs: 9_000_000n,
      timeZone: "America/Bogota",
    });
  const past = await soon(
    client.history(["/north/speed", 7], {
      from: "2026-12-01",
      to: new Date("2026-12-19T04:30:00Z"),
      every: "1d",
      points: 20,
      timeZone: "America/Bogota",
    }),
  );
  assert.deepEqual(past, {
    series: [
      {
        id: 7,
        path: "/north/speed",
        before: undefined,
        values: [],
        intervals: [
          {
            start: new Date(1_000),
            end: new Date(3_000),
            changes: 4,
            valued: 2_000,
            good: 0.5,
            average: 1.5,
            min: undefined,
            max: 2,
            last: 1,
            quality: "bad",
            reason: "STALE",
          },
        ],
      },
    ],
    interval: "1d",
    since: new Date(1_000),
    gaps: [{ from: new Date(0), to: new Date(1) }],
    from: new Date(0),
    to: new Date(9_000),
    timeZone: "America/Bogota",
  });
  assert.deepEqual(query(asked(plant)[0] as Asked), [
    ["from", "2026-12-01"],
    ["ids", "7"],
    ["interval", "1d"],
    ["max_points", "20"],
    ["paths", "/north/speed"],
    ["time_zone", "America/Bogota"],
    ["to", "2026-12-19T04:30:00.000Z"],
  ]);
});

test("every value comes in pages of the same range", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = (asked) => {
    const isSecond = url(asked).searchParams.get("cursor") === "two";
    return message(200, ReadHistoryResponseSchema, {
      series: [
        isSecond
          ? { variable: 7n, values: [value(2, 2_000_000n)] }
          : { variable: 7n, before: value(0.5, 0n), values: [value(1, 1_000_000n)] },
      ],
      nextCursor: isSecond ? "" : "two",
      fromUs: -1n,
      toUs: 9_000_001n,
    });
  };
  const found: unknown[] = [];
  for await (const { series } of client.historyValues(7, { from: "2026-12-01" })) {
    for (const { before, values } of series) {
      found.push(before?.data, ...values.map(({ data }) => data));
    }
  }
  assert.deepEqual(found, [0.5, 1, undefined, 2]);
  assert.equal(asked(plant).length, 2);
  assert.deepEqual(query(asked(plant)[1] as Asked), [
    ["cursor", "two"],
    ["from", "1969-12-31T23:59:59.999999Z"],
    ["ids", "7"],
    ["mode", "HISTORY_READ_MODE_RAW"],
    ["to", "1970-01-01T00:00:09.000001Z"],
  ]);
});

const file = (body: Readable): Answer => [200, { "content-type": "text/csv; charset=utf-8" }, body];

test("a file that is cut is never taken for whole", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const download = () => client.downloadHistory(["/a", "/b"], { from: "2026-12-01", every: "1h" });
  plant.answer = () => file(Readable.from(["time,id\n", "1,7\n"]));
  const whole = await soon(download());
  assert.equal(await soon(new Response(whole).text()), "time,id\n1,7\n");
  assert.deepEqual(query(asked(plant)[0] as Asked), [
    ["format", "HISTORY_FORMAT_CSV"],
    ["from", "2026-12-01"],
    ["interval", "1h"],
    ["paths", "/a"],
    ["paths", "/b"],
  ]);

  plant.answer = () =>
    file(
      Readable.from(
        (async function* () {
          yield "time,id\n";
          await sleep(100);
          throw new Error("the server stopped");
        })(),
      ),
    );
  const cut = await soon(download());
  await assert.rejects(soon(new Response(cut).text()), NotConnectedError);

  plant.answer = () => refusal(403, ErrorCode.PERMISSION_DENIED, "no");
  await assert.rejects(soon(download()), (error) => {
    return error instanceof ServerError && error.code === "PERMISSION_DENIED";
  });
  plant.answer = () => [200, { "content-type": "text/html" }, "<h1>Hello</h1>"];
  await assert.rejects(soon(download()), NotUnderstoodError);
});

test("what cannot be asked is not asked", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const wrong = new Date("what");
  await assert.rejects(client.history("/a", { from: wrong }), InvalidError);
  await assert.rejects(client.history("/a", { from: "2026-12-01", points: 0.5 }), InvalidError);
  const format = "xlsx" as "csv";
  await assert.rejects(client.downloadHistory("/a", { from: "2026-12-01", format }), InvalidError);
  assert.equal(asked(plant).length, 0);
});

test("the file of an image comes whole", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () => [200, { "content-type": "image/svg+xml" }, Readable.from(["<svg", "/>"])];
  const image = await soon(client.graphicFile(7n));
  assert.equal(new TextDecoder().decode(image), "<svg/>");
  assert.equal(plant.requests.at(-1)?.path, "/api/v1/graphics/7/file");
  plant.answer = () => refusal(404, ErrorCode.NOT_FOUND, "no");
  await assert.rejects(soon(client.graphicFile(8n)), ServerError);
});

test("a whole tenant comes in one file", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () => [200, { "content-type": "application/octet-stream" }, Readable.from(["who", "le"])];
  const file = await soon(client.exportTenant("a long enough sentence"));
  assert.equal(await new Response(file).text(), "whole");
  assert.equal(plant.requests.at(-1)?.path, "/api/v1/tenant/export");
});
