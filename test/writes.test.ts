// Writing and reading, when the connection is cut.
import assert from "node:assert/strict";
import test from "node:test";
import { ErrorCode } from "../dist/generated/cokuyo/v1/error_pb.js";
import {
  type Client,
  ClosedError,
  InvalidError,
  NotConnectedError,
  ServerError,
  type Stored,
  VariablesError,
  WriteUnknownError,
} from "../dist/index.js";
import { current, isSilent, type Line, missing, Plant, soon } from "./plant.ts";

/** What becomes of a write, which a test may look at later. */
function write(client: Client, value: number, giveUpAfter?: number): Promise<Stored> {
  const stored = client.write("/pump/speed", value, giveUpAfter === undefined ? {} : { giveUpAfter });
  stored.catch(() => {});
  return stored;
}

async function written(line: Line) {
  const [id, { writeId, values }] = await line.asked("writeValues");
  return { id, writeId, data: values[0]?.data?.data };
}

const int = (value: number) => ({ case: "intValue", value: BigInt(value) });

test("a write that was cut is sent again with its number and in order", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const first = write(client, 50);
  const [cut] = await plant.enter();
  const { writeId: ofFirst } = await written(cut);
  const second = write(client, 60);
  const { writeId: ofSecond } = await written(cut);
  assert.notEqual(ofFirst, ofSecond);
  cut.cut();

  const [line] = await plant.enter();
  for (const [writeId, value, seq] of [
    [ofFirst, 50, 7],
    [ofSecond, 60, 8],
  ] as const) {
    const again = await written(line);
    assert.equal(again.writeId, writeId);
    assert.deepEqual(again.data, int(value));
    line.stored(again.id, seq);
  }
  assert.deepEqual(await soon(first), { seq: 7, writeId: ofFirst });
  assert.equal((await soon(second)).seq, 8);
});

test("a write that was refused is not sent again", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const refused = write(client, 50);
  const [line] = await plant.enter();
  line.refuse((await written(line)).id, ErrorCode.UNAVAILABLE, { retryable: true });
  await assert.rejects(
    soon(refused),
    (error) => error instanceof ServerError && error.code === "UNAVAILABLE" && error.isRetryable,
  );
  void write(client, 60);
  assert.deepEqual((await written(line)).data, int(60));
});

test("nobody knows of a write without an answer", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const unanswered = write(client, 1, 300);
  const [line] = await plant.enter();
  await written(line);
  await assert.rejects(soon(unanswered), WriteUnknownError);
  line.cut();

  // The second time, a fault says nothing of the first.
  const faulty = write(client, 1);
  const [cut] = await plant.enter();
  await written(cut);
  cut.cut();
  const [again] = await plant.enter();
  again.refuse((await written(again)).id, ErrorCode.UNAVAILABLE);
  await assert.rejects(soon(faulty), WriteUnknownError);

  // And neither does closing the client.
  const left = write(client, 1);
  await written(again);
  client.close();
  await assert.rejects(soon(left), WriteUnknownError);
  await assert.rejects(client.write("/pump/speed", 1), ClosedError);
});

test("a write that never left was not done", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.pause();
  const begun = performance.now();
  await assert.rejects(soon(write(client, 1, 300)), NotConnectedError);
  assert(performance.now() - begun < 2_000);
  const endless = client.read(7, { giveUpAfter: Number.POSITIVE_INFINITY });
  endless.catch(() => {});
  assert(await isSilent(endless, 50));
  await assert.rejects(write(client, 1, 600_001), InvalidError);
  await assert.rejects(write(client, 1, Number.NaN), InvalidError);
});

test("a write is not sent when a computer that slept wakes up", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const late = write(client, 50);
  const [line] = await plant.enter();
  await written(line);
  const now = Date.now;
  t.after(() => {
    Date.now = now;
  });
  // The timers did not run meanwhile.
  Date.now = () => now() + 3_600_000;
  line.cut();
  const [next] = await plant.enter();
  await assert.rejects(soon(late, 1_000), WriteUnknownError);
  void write(client, 60);
  assert.deepEqual((await written(next)).data, int(60));
});

test("several values are written at once", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const stored = client.writeAll(
    new Map<string | number, number | bigint | boolean | string>([
      ["/a", 1.5],
      ["/b", "auto"],
      [3, true],
      ["/d", 2n ** 63n - 1n],
      // It may have been rounded, so it is not sent as an integer.
      ["/e", 2 ** 60],
    ]),
    { time: new Date(5_000) },
  );
  const [line] = await plant.enter();
  const [id, { values }] = await line.asked("writeValues");
  line.stored(id, 3);
  assert.equal((await soon(stored)).seq, 3);
  assert.deepEqual(
    values.map(({ variable, data }) => [variable?.variable.value, data?.data.case, data?.data.value]),
    [
      ["/a", "floatValue", 1.5],
      ["/b", "textValue", "auto"],
      [3n, "boolValue", true],
      ["/d", "intValue", 2n ** 63n - 1n],
      ["/e", "floatValue", 2 ** 60],
    ],
  );
  assert(values.every(({ sourceTimeUs }) => sourceTimeUs === 5_000_000n));
  for (const wrong of [2n ** 63n, null, undefined, {}] as never[]) {
    await assert.rejects(client.write("/a", wrong), InvalidError);
  }
  await assert.rejects(client.write(1.5, 1), InvalidError);
  await assert.rejects(client.write("/a", 1, { time: new Date("never") }), InvalidError);
});

test("a read is asked again and keeps the order", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const read = client.read(["/a", 2, "/c"]);
  const [cut] = await plant.enter();
  await cut.asked("readValues");
  cut.cut();
  const [line] = await plant.enter();
  const [id, { ids, paths }] = await line.asked("readValues");
  assert.deepEqual([ids, paths], [[2n], ["/a", "/c"]]);
  // First the ids and then the paths.
  const variables = [current(2, 20), current(1, 10), current(3, 30)];
  line.reply(id, { case: "readValues", value: { variables } });
  const readings = await soon(read);
  assert.deepEqual(
    readings.map(({ name, id, value }) => [name, id, value?.data]),
    [
      ["/a", 1, 10],
      [2, 2, 20],
      ["/c", 3, 30],
    ],
  );
  assert.deepEqual(readings[0]?.value, {
    data: 10,
    type: "int",
    time: new Date(1_000),
    timeUs: 1_000_001,
    quality: "good",
    reason: undefined,
  });

  const one = client.read("/none");
  const [next] = await line.asked("readValues");
  line.reply(next, { case: "readValues", value: { variables: [missing()] } });
  await assert.rejects(soon(one), (error) => {
    assert(error instanceof VariablesError);
    assert.deepEqual(
      error.refused.map(([name, { code }]) => [name, code]),
      [["/none", "NOT_FOUND"]],
    );
    return true;
  });
});

test("a large read is several requests", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const names = Array.from({ length: 25_000 }, (_, index) => index + 1);
  const read = client.read(names);
  const [line] = await plant.enter();
  for (const size of [10_000, 10_000, 5_000]) {
    const [id, { ids }] = await line.asked("readValues");
    assert.equal(ids.length, size);
    const variables = ids.map((id) => current(Number(id), 0));
    line.reply(id, { case: "readValues", value: { variables } });
  }
  assert.deepEqual(
    (await soon(read)).map(({ id }) => id),
    names,
  );
});

test("only so many requests wait at the same time", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const writes = Array.from({ length: 200 }, (_, value) => write(client, value));
  const [line] = await plant.enter();
  const waiting: bigint[] = [];
  for (let count = 0; count < 60; count += 1) {
    waiting.push((await written(line)).id);
  }
  assert(await line.isSilent(200), "there were more");
  for (let done = 0; done < 200; done += 1) {
    line.stored(waiting.shift() as bigint, done + 1);
    if (done < 140) {
      waiting.push((await written(line)).id);
    }
  }
  await soon(Promise.all(writes));
});

test("a request that is too large is not sent", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const large = client.write("/note", "x".repeat(5 * 1024 * 1024));
  large.catch(() => {});
  const [line] = await plant.enter();
  await assert.rejects(soon(large), InvalidError);
  void write(client, 1);
  await written(line);
});
