// The alarms, when the connection is cut.
import assert from "node:assert/strict";
import { suite, test } from "node:test";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  ActiveAlarmSchema,
  ActOnAlarmsResponseSchema,
  AlarmUpdateSchema,
} from "../dist/generated/cokuyo/v1/active_alarms_pb.js";
import { AlarmPriority, LimitLevel } from "../dist/generated/cokuyo/v1/alarm_pb.js";
import { ErrorCode } from "../dist/generated/cokuyo/v1/error_pb.js";
import { FolderAction } from "../dist/generated/cokuyo/v1/role_pb.js";
import {
  type AlarmNews,
  AlarmsError,
  type Client,
  type FollowingAlarms,
  InvalidError,
  NothingLeftError,
  NotUnderstoodError,
  WriteUnknownError,
} from "../dist/index.js";
import { isSilent, type Line, Plant, soon, value } from "./plant.ts";

type Alarm = MessageInitShape<typeof ActiveAlarmSchema>;

/** An alarm that is active since a batch. */
function active(id: number, seq: number, priority = AlarmPriority.HIGH, comment?: string): Alarm {
  const acknowledged = comment === undefined ? {} : { acknowledged: { by: { name: "Ana" }, comment } };
  return {
    alarm: BigInt(id),
    path: `/north/${id}`,
    priority,
    activation: { seq: BigInt(seq), value: value(90), ...acknowledged },
  };
}

function update(line: Line, subscription: number, more: MessageInitShape<typeof AlarmUpdateSchema>): void {
  line.say({ case: "alarmUpdate", value: { subscription, ...more } });
}

async function open(plant: Plant): Promise<[Line, number]> {
  const [line] = await plant.enter();
  const [id, { subscription }] = await line.asked("subscribeAlarms");
  line.reply(id, { case: "subscribeAlarms", value: { longestShelvingMs: 28_800_000n } });
  return [line, subscription];
}

async function follow(plant: Plant, client: Client): Promise<[FollowingAlarms, Line, number]> {
  const beginning = client.followAlarms("/north");
  const [line, number] = await open(plant);
  return [await soon(beginning), line, number];
}

async function news(following: FollowingAlarms): Promise<AlarmNews> {
  const { value } = await soon(following.next());
  assert(value, "there are no more news");
  return value;
}

const ids = (alarms: readonly { id: number }[]) => alarms.map(({ id }) => id);

suite("alarms", { concurrency: true }, () => {
  test("the list is given whole, and then what changes", async (t) => {
    const plant = await Plant.start(t);
    const [following, line, number] = await follow(plant, await plant.client());
    const first = following.next();
    update(line, number, { changed: [active(1, 5, undefined, "on my way"), active(2, 6)], more: true });
    assert(await isSilent(first, 100), "the list is not whole yet");
    update(line, number, { changed: [active(3, 4, AlarmPriority.CRITICAL), active(4, 9)] });
    const { value: whole } = await soon(first);
    assert.deepEqual([ids(whole?.changed ?? []), whole?.gone, whole?.isCurrent], [[3, 4, 2, 1], [], true]);

    update(line, number, { changed: [active(2, 20)], removed: [3n] });
    const { changed, gone } = await news(following);
    assert.equal(changed[0]?.activation?.seq, 20);
    assert.deepEqual([gone[0]?.path, gone[0]?.priority], ["/north/3", "critical"]);
    assert.deepEqual(ids(following.list), [2, 4, 1]);
    const last = following.list[2]?.activation;
    assert.equal(last?.isOver, false);
    assert.equal(last?.value?.data, 90);
    assert.deepEqual([last?.acknowledged?.by.name, last?.acknowledged?.comment], ["Ana", "on my way"]);
  });

  test("an alarm says what its message means and what may be done with it", async (t) => {
    const plant = await Plant.start(t);
    const [following, line, number] = await follow(plant, await plant.client());
    assert.equal(following.longestShelving, 28_800_000);
    const condition = {
      condition: { case: "limit", value: { level: LimitLevel.HIGH, limit: 80 } },
    } as const;
    const automatic = { condition, unit: "rpm" };
    const actions = [FolderAction.ACKNOWLEDGE];
    const alarm: Alarm = { ...active(1, 5), automatic, actions } as Alarm;
    update(line, number, { changed: [alarm, active(2, 4)] });
    const [first, second] = (await news(following)).changed;
    assert.equal(first?.automatic?.unit, "rpm");
    assert.equal(first?.automatic?.condition?.condition.case, "limit");
    assert.deepEqual(first?.actions, actions);
    assert.deepEqual([second?.automatic, second?.actions], [undefined, []]);
  });

  test("after a cut only what is different is told", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    let [following, line, number] = await follow(plant, client);
    update(line, number, { changed: [active(1, 5), active(2, 6), active(3, 7)] });
    await news(following);
    line.cut();
    assert.deepEqual(await news(following), { changed: [], gone: [], isCurrent: false });
    assert.equal(following.isCurrent, false);
    assert.equal(following.list.length, 3, "what was known stays");

    [line, number] = await open(plant);
    update(line, number, { changed: [active(1, 5), active(3, 7, undefined, ""), active(4, 8)] });
    const { changed, gone, isCurrent } = await news(following);
    assert.deepEqual([ids(changed), ids(gone), isCurrent], [[4, 3], [2], true]);
    assert.deepEqual(ids(following.list), [4, 1, 3]);

    update(line, number, { folderRemoved: true });
    assert.equal((await news(following)).gone.length, 3);
    await assert.rejects(soon(following.next()), NothingLeftError);
  });

  test("a slow program gets how it is at the end", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const beginning = client.followAlarms(12, { minPriority: "medium", withHidden: true });
    const [line] = await plant.enter();
    const [id, request] = await line.asked("subscribeAlarms");
    assert.deepEqual(request.folder?.folder, { case: "id", value: 12n });
    assert.deepEqual([request.minPriority, request.includeHidden], [AlarmPriority.MEDIUM, true]);
    line.reply(id, { case: "subscribeAlarms", value: {} });
    const following = await soon(beginning);
    update(line, request.subscription, {});
    assert.deepEqual(await news(following), { changed: [], gone: [], isCurrent: true });
    for (let seq = 1; seq <= 500; seq += 1) {
      update(line, request.subscription, { changed: [active(1, seq)] });
      update(line, request.subscription, { removed: [1n] });
    }
    update(line, request.subscription, { changed: [active(2, 501)] });
    // The answer comes after all of that.
    const read = client.read([]).then(() => client.read(7));
    const [reading] = await line.asked("readValues");
    line.reply(reading, { case: "readValues", value: { variables: [] } });
    await assert.rejects(read, NotUnderstoodError);
    const { changed, gone } = await news(following);
    assert.deepEqual([ids(changed), ids(gone)], [[2], []]);
    following.close();
    assert.equal(await line.unsubscribed(), request.subscription);
  });

  test("what is asked of the alarms is asked again after a cut", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const answer = (line: Line, id: bigint, value: MessageInitShape<typeof ActOnAlarmsResponseSchema>) =>
      line.reply(id, { case: "actOnAlarms", value });
    const seen = [
      { id: 1, seq: 5 },
      { id: 2, seq: 6 },
    ];
    const acknowledged = client.acknowledge(seen, { comment: "On my way" });
    let [line] = await plant.enter();
    const [, first] = await line.asked("actOnAlarms");
    line.cut();
    [line] = await plant.enter();
    const [id, { action }] = await line.asked("actOnAlarms");
    assert.deepEqual(action, first.action);
    assert(action.case === "acknowledge");
    assert.deepEqual(
      action.value.alarms.map(({ alarm, seq }) => [alarm, seq]),
      [
        [1n, 5n],
        [2n, 6n],
      ],
    );
    assert.equal(action.value.comment, "On my way");
    const conflict = { code: ErrorCode.CONFLICT, message: "it is active again" };
    answer(line, id, { results: [{ alreadyDone: true }, { error: conflict }] });
    await assert.rejects(soon(acknowledged), (error) => {
      assert(error instanceof AlarmsError);
      assert.deepEqual(
        error.refused.map(([id, { code }]) => [id, code]),
        [[2, "CONFLICT"]],
      );
      return true;
    });

    const shelved = client.shelve([4, 5], { duration: 60_000, reason: "Cleaning" });
    const [shelving, request] = await line.asked("actOnAlarms");
    assert(request.action.case === "shelve");
    const { alarms, durationMs, reason } = request.action.value;
    assert.deepEqual([alarms, durationMs, reason], [[4n, 5n], 60_000n, "Cleaning"]);
    answer(line, shelving, { results: [{}, {}] });
    await soon(shelved);

    const lost = client.unshelve(4, { giveUpAfter: 200 });
    await line.asked("actOnAlarms");
    await assert.rejects(soon(lost), WriteUnknownError);
    await client.putBackInService([]);
    const many = Array.from({ length: 10_001 }, (_, id) => id);
    await assert.rejects(client.takeOutOfService(many, { reason: "Repair" }), InvalidError);
    await assert.rejects(client.unshelve(-1), InvalidError);
  });
});
