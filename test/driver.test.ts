// What a driver publishes and takes, when the connection is cut.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ErrorCode, type ErrorSchema } from "../dist/generated/lirays/v1/error_pb.js";
import { GoodbyeReason } from "../dist/generated/lirays/v1/live_pb.js";
import type { WriteResult } from "../dist/generated/lirays/v1/publish_pb.js";
import { Quality, Reason } from "../dist/generated/lirays/v1/values_pb.js";
import {
  type Command,
  type CommandNews,
  type Driver,
  type Following,
  type LiraysError,
  NotConnectedError,
  NothingLeftError,
  ReplacedError,
  ServerError,
  VariablesError,
  WriteUnknownError,
} from "../dist/index.js";
import { current, type Line, missing, Plant, refusal, sleep, soon, value } from "./plant.ts";

/** The number and the value of what arrives, or its quality when it has no value. */
async function next(line: Line): Promise<[number: number, said: bigint | string | undefined]> {
  const { number, integrations } = await line.publish();
  const reading = integrations[0]?.readings[0]?.reading;
  assert(reading?.case !== "writeResult", "it is the result of a write");
  const said =
    reading?.case === "value" ? reading.value.data?.data.value : Quality[reading?.value?.quality ?? 0];
  return [Number(number), said as bigint | string | undefined];
}

async function result(line: Line): Promise<[number: number, result: WriteResult]> {
  const { number, integrations } = await line.publish();
  const reading = integrations[0]?.readings[0]?.reading;
  assert(reading?.case === "writeResult", `it is not a result, but ${reading?.case}`);
  return [Number(number), reading.value];
}

/** Publishes without waiting for the answer. It gives the error, if there is any. */
function publish(driver: Driver, data: number, giveUpAfter = 10_000): Promise<LiraysError | undefined> {
  return soon(
    driver.publish(7, data, { giveUpAfter }).then(
      () => undefined,
      (error) => error,
    ),
  );
}

const unavailable: MessageInitShape<typeof ErrorSchema> = {
  code: ErrorCode.UNAVAILABLE,
  message: "the disk does not answer",
  retryable: true,
  retryAfterMs: 10,
};

test("what was cut is sent again only if it is not stored", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const cut = await plant.enterDriver(4);
  const published = [];
  for (const number of [5, 6, 7, 8]) {
    published.push(publish(driver, number));
    assert.deepEqual(await next(cut), [number, BigInt(number)]);
  }
  cut.publishStored(5);
  assert.equal(await published[0], undefined);
  cut.cut();

  // It stored one more before the cut.
  const line = await plant.enterDriver(6);
  assert.equal(await published[1], undefined);
  assert.deepEqual(await next(line), [7, "GOOD"], "the server marked it");
  assert.deepEqual(await next(line), [8, 7n]);
  assert.deepEqual(await next(line), [9, 8n]);
  for (const number of [7, 8, 9]) {
    line.publishStored(number);
  }
  assert.deepEqual(await Promise.all(published), [undefined, undefined, undefined, undefined]);
});

test("one that is refused gives its number to the next", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const line = await plant.enterDriver(0);
  const published = [];
  for (const number of [1, 2, 3, 4]) {
    published.push(publish(driver, number));
    await next(line);
  }
  line.publishStored(1);
  line.notStored(2, { code: ErrorCode.PERMISSION_DENIED, message: "not in the table" });
  line.notStored(3, unavailable);
  line.notStored(4, unavailable);
  assert.deepEqual(await next(line), [2, 3n]);
  assert.deepEqual(await next(line), [3, 4n]);
  // The disk fails now, and nothing is lost.
  line.notStored(2, unavailable);
  line.notStored(3, unavailable);
  assert.deepEqual(await next(line), [2, 3n]);
  assert.deepEqual(await next(line), [3, 4n]);
  line.publishStored(2);
  line.publishStored(3);
  const [first, second, ...rest] = await Promise.all(published);
  assert.deepEqual([first, ...rest], [undefined, undefined, undefined]);
  assert(second instanceof ServerError && second.code === "PERMISSION_DENIED");
});

test("what waits too long says whether it may be stored", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const line = await plant.enterDriver(0);
  const unknown = publish(driver, 1, 200);
  await next(line);
  assert((await unknown) instanceof WriteUnknownError);

  const refused = publish(driver, 2, 300);
  await next(line);
  line.notStored(1, { ...unavailable, retryAfterMs: 5_000 });
  line.notStored(2, unavailable);
  const error = await refused;
  assert(error instanceof ServerError && error.code === "UNAVAILABLE", String(error));

  line.cut();
  while (driver.connection.state !== "lost") {
    await sleep(5);
  }
  assert((await publish(driver, 3, 200)) instanceof NotConnectedError);
});

test("a path is asked once, and again when its variable is gone", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const line = await plant.enterDriver(0);
  const values = new Map([
    ["/a", 1],
    ["/b", 2],
  ]);
  const time = new Date(1_700_000_000_000);
  const options = { quality: "bad", reason: "COMMUNICATION_FAILURE", isLate: true, time } as const;
  const first = driver.publishAll(values, options);
  // One that comes later does not get ahead of it.
  const later = driver.publish(8, 3);
  const [id, asked] = await line.asked("readValues");
  assert.deepEqual(asked.paths, ["/a", "/b"]);
  const variables = [current(7, 0), current(8, 0)];
  line.reply(id, { case: "readValues", value: { variables } });
  const { backfill, integrations } = await line.publish();
  assert(backfill);
  const readings = integrations[0]?.readings ?? [];
  assert.deepEqual(
    readings.map(({ variable }) => variable),
    [7n, 8n],
  );
  const reading = readings[1]?.reading;
  assert(reading?.case === "value");
  assert.equal(reading.value.quality, Quality.BAD);
  assert.equal(reading.value.reason, Reason.COMMUNICATION_FAILURE);
  assert.equal(reading.value.sourceTimeUs, 1_700_000_000_000_000n);
  line.publishStored(1);
  await soon(first);
  assert.deepEqual(await next(line), [2, 3n]);
  line.publishStored(2);
  await soon(later);

  const removed = driver.publishAll(values);
  await line.publish();
  line.publishStored(3, [8n]);
  await assert.rejects(soon(removed), (error) => {
    assert(error instanceof VariablesError);
    assert.deepEqual(
      error.refused.map(([name, { code }]) => [name, code]),
      [["/b", "NOT_FOUND"]],
    );
    return true;
  });
  const gone = driver.publish("/b", 1);
  const [again, { paths }] = await line.asked("readValues");
  assert.deepEqual(paths, ["/b"]);
  line.reply(again, { case: "readValues", value: { variables: [missing()] } });
  await assert.rejects(soon(gone), VariablesError);

  const quality = driver.setQuality([7], "uncertain");
  assert.deepEqual(await next(line), [4, "UNCERTAIN"]);
  line.publishStored(4);
  await soon(quality);
});

async function taken(commands: Following<CommandNews>): Promise<Command> {
  const { value } = await soon(commands.next());
  assert(value?.type === "command", `it is not a command, but ${value?.type}`);
  return value;
}

test("commands are taken, answered and taken again after a cut", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const cut = await plant.enterDriver(0);
  const following = driver.commands(["/target", "/other"]);
  const [id, request] = await cut.asked("subscribe");
  assert.equal(request.mode.case, "commands");
  const variables = [current(7, 0), current(8, 0)];
  cut.reply(id, { case: "subscribe", value: { variables, afterSeq: 3n } });
  const commands = await soon(following);
  cut.say({
    case: "update",
    value: {
      subscription: 1,
      batch: { seq: 4n },
      changes: [
        { variable: 7n, value: value(30), writeId: 99n },
        { variable: 7n, value: value(40) },
        // It is of a newer server.
        { variable: 8n, value: {} },
      ],
    },
  });
  const [first, second] = [await taken(commands), await taken(commands)];
  assert.deepEqual([first.name, first.id, first.value.data], ["/target", 7, 30]);
  const [, notRead] = await result(cut);
  assert.match(notRead.failure, /does not know this type/);
  const answered = first.applied();
  await assert.rejects(first.failed("no"), /already answered/);
  const [number, applied] = await result(cut);
  assert.deepEqual([number, applied.writeId, applied.seq, applied.applied], [2, 99n, 4n, true]);
  cut.cut();

  const failed = second.failed(new Error("the arm is blocked"));
  const line = await plant.enterDriver(1);
  const [again, { ids, paths }] = await line.asked("subscribe");
  assert.deepEqual([ids, paths], [[7n, 8n], []]);
  line.reply(again, { case: "subscribe", value: { variables, afterSeq: 5n } });
  assert.deepEqual(await result(line), [2, applied], "it was not stored");
  const [last, refused] = await result(line);
  assert.deepEqual([last, refused.writeId, refused.failure], [3, undefined, "the arm is blocked"]);
  line.publishStored(2);
  line.publishStored(3);
  await soon(Promise.all([answered, failed]));

  line.say({ case: "update", value: { subscription: 1, batch: { seq: 6n }, removed: [7n, 8n] } });
  for (const name of ["/target", "/other"]) {
    const { value } = await soon(commands.next());
    assert(value?.type === "lost" && value.name === name);
  }
  await assert.rejects(soon(commands.next()), NothingLeftError);
});

test("one that is replaced leaves its place", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const line = await plant.enterDriver(0);
  const following = driver.commands(7);
  const [id] = await line.asked("subscribe");
  line.open(id, [[7, 0]]);
  const commands = await soon(following);
  const pending = publish(driver, 1);
  await next(line);
  line.goodbye(GoodbyeReason.REPLACED);
  assert((await pending) instanceof WriteUnknownError);
  assert((await publish(driver, 2)) instanceof ReplacedError);
  await assert.rejects(soon(commands.next()), ReplacedError);
  await assert.rejects(soon(driver.read(7)), ReplacedError);
  const { connection } = driver;
  assert(connection.state === "lost" && connection.error instanceof ReplacedError);
  assert(await plant.isLeftAlone(1_500));
});

test("one whose driver is disabled waits, and one that is revoked stops", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const first = await plant.enterDriver(0);
  const stored = publish(driver, 1);
  await next(first);
  first.publishStored(1);
  assert.equal(await stored, undefined);
  first.goodbye(GoodbyeReason.UNSPECIFIED, unavailable);
  // It connects again by itself, with nothing to say but what it had given.
  const line = await plant.enterDriver(1);
  assert.deepEqual(await next(line), [2, "GOOD"]);
  plant.answer = ({ path }) =>
    path === "/api/v1/auth/driver-login"
      ? refusal(401, ErrorCode.UNAUTHENTICATED, "it was revoked")
      : undefined;
  line.goodbye(GoodbyeReason.REVOKED);
  while (driver.connection.state !== "lost") {
    await sleep(5);
  }
  const error = await publish(driver, 2);
  assert(error instanceof ServerError && error.code === "UNAUTHENTICATED", String(error));
  assert(await plant.isLeftAlone(1_500));
});

test("a driver that is closed says so to all that waits", async (t) => {
  const plant = await Plant.start(t);
  const driver = await plant.driver();
  const line = await plant.enterDriver(0);
  const pending = publish(driver, 1);
  await next(line);
  driver.close();
  assert((await pending) instanceof WriteUnknownError);
  await assert.rejects(driver.publish(7, 1), /closed/);
  assert.equal(await line.hear(), undefined);
});
