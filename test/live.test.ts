// Following, when the connection is cut.
import assert from "node:assert/strict";
import { suite, test } from "node:test";
import { ErrorCode } from "../dist/generated/cokuyo/v1/error_pb.js";
import { GoodbyeReason } from "../dist/generated/cokuyo/v1/live_pb.js";
import {
  type Client,
  type Connection,
  connect,
  type EveryNews,
  type Following,
  type FollowingEvery,
  InvalidError,
  type News,
  NoAnswerError,
  NothingLeftError,
  ServerError,
  SessionEndedError,
  VariablesError,
} from "../dist/index.js";
import { current, isSilent, type Line, missing, Plant, refusal, sleep, soon } from "./plant.ts";

const TEMPERATURE = "/north/line1/temperature";

async function news<T extends News | EveryNews>(following: Following<T>): Promise<T> {
  const { value } = await soon(following.next());
  assert(value, "there are no more news");
  return value;
}

/** The value of the next news, and whether it is current. */
async function next(following: Following): Promise<[data: unknown, isCurrent: boolean]> {
  const one = await news(following);
  assert(one.type === "update", `it is ${one.type}`);
  return [one.value?.data, one.isCurrent];
}

/** Follows a variable, whose id is 7 and has 20. */
async function follow(plant: Plant, client: Client): Promise<[Following, Line, number]> {
  const beginning = client.follow(TEMPERATURE);
  const [line] = await plant.enter();
  const [id, { paths, subscription }] = await line.asked("subscribe");
  assert.deepEqual(paths, [TEMPERATURE]);
  line.open(id, [[7, 20]]);
  const following = await soon(beginning);
  assert.deepEqual(await next(following), [20, true]);
  return [following, line, subscription];
}

/** Follows every change of a variable, whose id is 7. */
async function followEvery(plant: Plant, client: Client): Promise<[FollowingEvery, Line, number]> {
  const beginning = client.followEvery(TEMPERATURE);
  const [line] = await plant.enter();
  const [id, { mode, subscription }] = await line.asked("subscribe");
  assert(mode.case === "every");
  assert.equal(mode.value.afterSeq, undefined);
  line.open(id, [[7, 20]], 100);
  const following = await soon(beginning);
  const start = await news(following);
  assert(start.type === "start");
  assert.deepEqual(
    start.readings.map(({ name, id, value }) => [name, id, value?.data]),
    [[TEMPERATURE, 7, 20]],
  );
  assert.equal(following.lastSeq, 100);
  return [following, line, subscription];
}

async function nextBatch(following: FollowingEvery): Promise<[seq: number, data: unknown[]]> {
  const batch = await news(following);
  assert(batch.type === "batch", `it is ${batch.type}`);
  return [batch.seq, batch.changes.map(({ value }) => value?.data)];
}

async function askedAfter(line: Line): Promise<[id: bigint, subscription: number, after: number]> {
  const [id, { mode, subscription }] = await line.asked("subscribe");
  assert(mode.case === "every");
  return [id, subscription, Number(mode.value.afterSeq)];
}

// These are measured or keep the process busy, so nothing else runs meanwhile.
test("a server that stops is looked for at once", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  let [, line] = await follow(plant, client);
  for (const reason of [GoodbyeReason.SHUTTING_DOWN, GoodbyeReason.PERMISSIONS_CHANGED]) {
    const begun = performance.now();
    line.goodbye(reason);
    [line] = await plant.enter();
    await line.asked("subscribe");
    if (reason === GoodbyeReason.SHUTTING_DOWN) {
      assert(performance.now() - begun < 500);
    }
  }
});

test("a program that was busy does not take the server for dead", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  client.read(7).catch(() => {});
  const line = await plant.nextLine();
  await line.hello();
  line.welcome(100);
  await line.asked("readValues");
  line.say({ case: "ping", value: {} });
  const begun = performance.now();
  while (performance.now() - begun < 500) {}
  assert.equal((await line.hear())?.case, "pong");
});

test("many variables are asked for in parts", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const beginning = client.follow(Array.from({ length: 20_001 }, (_, index) => index + 1));
  const [line] = await plant.enter();
  const [id, { ids, subscription }] = await line.asked("subscribe");
  assert.equal(ids.length, 10_000);
  line.open(
    id,
    ids.map((id) => [Number(id), 0]),
  );
  for (const size of [10_000, 1]) {
    const [id, more] = await line.asked("addVariables");
    assert.equal(more.subscription, subscription);
    assert.equal(more.ids.length, size);
    const variables = more.ids.map((id) => current(Number(id), 0));
    line.reply(id, { case: "addVariables", value: { variables } });
  }
  const following = await soon(beginning);
  for (let count = 0; count < 20_001; count += 1) {
    assert.deepEqual(await next(following), [0, true]);
  }
});

// They wait most of the time, so they do it together.
suite("following", { concurrency: true }, () => {
  test("what is followed survives a cut", async (t) => {
    const plant = await Plant.start(t);
    const states: Connection["state"][] = [];
    const client = await connect(
      plant.address,
      { token: "token" },
      { onConnection: ({ state }) => states.push(state) },
    );
    t.after(() => client.close());
    const [following, cut, number] = await follow(plant, client);
    cut.update(number, [[7, 21]]);
    assert.deepEqual(await next(following), [21, true]);
    assert.equal(client.connection.state, "open");

    cut.cut();
    assert.deepEqual(await next(following), [21, false]);
    assert.equal(client.connection.state, "lost");

    const [line] = await plant.enter();
    const [id, { ids, paths }] = await line.asked("subscribe");
    // It may have moved meanwhile, so it is asked for by its id.
    assert.deepEqual([ids, paths], [[7n], []]);
    line.open(id, [[7, 30]]);
    assert.deepEqual(await next(following), [30, true]);
    client.close();
    assert.deepEqual(await soon(following.next()), { done: true, value: undefined });
    await sleep(0);
    assert.deepEqual(states, ["connecting", "open", "lost", "open", "idle"]);
  });

  test("a slow program gets only the last value", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const [following, line, number] = await follow(plant, client);
    for (let data = 0; data < 1_000; data += 1) {
      line.update(number, [[7, data]]);
    }
    const read = client.read(7);
    const [id] = await line.asked("readValues");
    line.reply(id, { case: "readValues", value: { variables: [current(7, 999)] } });
    await soon(read);
    assert.deepEqual(await next(following), [999, true]);
    assert(await isSilent(following.next(), 50));
  });

  test("the interval is asked for each time", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const beginning = client.follow([7], { interval: 500 });
    const [cut] = await plant.enter();
    await cut.asked("subscribe");
    cut.cut();
    const [line] = await plant.enter();
    const [id, { mode }] = await line.asked("subscribe");
    assert(mode.case === "latest");
    assert.equal(mode.value.intervalMs, 500);
    line.open(id, [[7, 1]]);
    await soon(beginning);
  });

  test("nothing is followed when a variable does not exist", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    let line: Line | undefined;
    for (const mode of ["follow", "followEvery"] as const) {
      const beginning: Promise<unknown> = client[mode](["/a", "/b"]);
      beginning.catch(() => {});
      line ??= (await plant.enter())[0];
      const [id, { subscription }] = await line.asked("subscribe");
      line.reply(id, { case: "subscribe", value: { variables: [current(1, 1), missing()] } });
      assert.equal(await line.unsubscribed(), subscription);
      await assert.rejects(soon(beginning), (error) => {
        assert(error instanceof VariablesError);
        assert.deepEqual(
          error.refused.map(([name]) => name),
          ["/b"],
        );
        return true;
      });
    }
    await assert.rejects(client.follow([]), InvalidError);
    await assert.rejects(client.followEvery(7, { after: -1 }), InvalidError);
  });

  test("a variable that is removed is lost", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const beginning = client.follow(["/a", "/b"]);
    const [cut] = await plant.enter();
    const [id, { subscription }] = await cut.asked("subscribe");
    cut.open(id, [
      [1, 1],
      [2, 2],
    ]);
    const following = await soon(beginning);
    await next(following);
    await next(following);
    cut.say({ case: "update", value: { subscription, removed: [1n] } });
    const lost = await news(following);
    assert(lost.type === "lost");
    assert.deepEqual([lost.name, lost.error.code], ["/a", "NOT_FOUND"]);

    // The other one was removed during a cut.
    cut.cut();
    assert.deepEqual(await next(following), [2, false]);
    const [line] = await plant.enter();
    const [again, { ids }] = await line.asked("subscribe");
    assert.deepEqual(ids, [2n]);
    line.reply(again, { case: "subscribe", value: { variables: [missing()] } });
    assert.equal((await news(following)).type, "lost");
    await assert.rejects(soon(following.next()), NothingLeftError);
  });

  test("it stops when nobody follows", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const [following, line, number] = await follow(plant, client);
    // Leaving the loop closes it.
    setTimeout(() => line.update(number, [[7, 21]]), 10);
    for await (const _ of following) {
      break;
    }
    assert.equal(await line.unsubscribed(), number);
    // Nothing needs the connection, so it is not opened again.
    line.cut();
    assert(await plant.isLeftAlone(500));
    assert.equal(client.connection.state, "idle");
    assert(await plant.isLeftAlone(1_000));

    const [another, last] = await follow(plant, client);
    const waiting = another.next();
    another.close();
    assert.equal((await soon(waiting)).done, true);
    await last.unsubscribed();
    client.close();
    assert.equal(await last.hear(), undefined);
  });

  test("every change arrives once although a batch is cut", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const [following, cut, number] = await followEvery(plant, client);
    cut.update(number, [[7, 1]], { seq: 101 });
    cut.update(number, [[7, 2]], { seq: 105, more: true });
    assert.deepEqual(await nextBatch(following), [101, [1]]);
    // Half of the batch is not a batch.
    cut.cut();

    const [line] = await plant.enter();
    const [id, again, after] = await askedAfter(line);
    assert.equal(after, 101);
    line.open(id, [[7, 0]], 101);
    line.update(again, [[7, 2]], { seq: 105, more: true });
    line.update(again, [[7, 3]], { seq: 105 });
    assert.deepEqual(await nextBatch(following), [105, [2, 3]]);
    assert.equal(following.lastSeq, 105);

    line.say({ case: "gap", value: { subscription: again, throughSeq: 200n } });
    assert.deepEqual(await news(following), { type: "gap", throughSeq: 200 });
    line.cut();
    const [last] = await plant.enter();
    assert.equal((await askedAfter(last))[2], 200);
  });

  test("a program goes on where it was before it stopped", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const beginning = client.followEvery(7, { after: 40 });
    const [line] = await plant.enter();
    const [id, number, after] = await askedAfter(line);
    assert.equal(after, 40);
    line.open(id, [[7, 0]], 40);
    line.update(number, [[7, 5]], { seq: 41 });
    const following = await soon(beginning);
    assert.equal(following.lastSeq, 40);
    assert.deepEqual(await nextBatch(following), [41, [5]]);

    const never = client.followEvery(7, { after: 1_000 });
    line.refuse((await askedAfter(line))[0], ErrorCode.OUT_OF_RANGE);
    await assert.rejects(
      soon(never),
      (error) => error instanceof ServerError && error.code === "OUT_OF_RANGE",
    );
  });

  test("a slow program makes the server wait and misses nothing", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const [following, line, number] = await followEvery(plant, client);
    // The most that may wait is 50,000 changes, which are 50 of these batches.
    const changes = Array.from({ length: 1_000 }, (_, data) => [7, data] as const);
    for (let seq = 101; seq <= 160; seq += 1) {
      line.update(number, changes, { seq });
    }
    assert.equal(await line.unsubscribed(), number);
    // The one too many is kept, and those that were on their way are not.
    for (let seq = 101; seq <= 125; seq += 1) {
      assert.equal((await nextBatch(following))[0], seq);
    }
    assert(await line.isSilent(100), "it went on too early");
    await nextBatch(following);
    const [id, again, after] = await askedAfter(line);
    assert.equal(after, 151);
    line.open(id, [[7, 0]], 151);
    line.update(again, [[7, 1]], { seq: 152 });
    for (let seq = 127; seq <= 152; seq += 1) {
      assert.equal((await nextBatch(following))[0], seq);
    }
  });

  test("a token that ends is changed before and after", async (t) => {
    const plant = await Plant.start(t);
    plant.tokensLast = 3_000;
    const client = await plant.client();
    plant.tokensLast = 900_000;
    const [, first] = await follow(plant, client);
    // The clock of the timers is another one, and may be ahead.
    const now = Date.now;
    t.mock.method(Date, "now", () => now() - 100);
    const [id, { accessToken }] = await first.asked("refreshSession");
    assert.equal(accessToken, "access-2");
    first.reply(id, { case: "refreshSession", value: {} });

    first.goodbye(GoodbyeReason.TOKEN_EXPIRED);
    const [second, hello] = await plant.enter();
    assert.equal(hello.accessToken, "access-3");
    second.goodbye(GoodbyeReason.REVOKED);

    // Hello may be what finds it out.
    const third = await plant.nextLine();
    assert.equal((await third.hello()).accessToken, "access-4");
    const expired = { code: ErrorCode.UNAUTHENTICATED, message: "it expired" };
    third.goodbye(GoodbyeReason.REFUSED, expired);
    const fourth = await plant.nextLine();
    assert.equal((await fourth.hello()).accessToken, "access-5");

    // It is not asked for without end.
    const read = client.read(7);
    read.catch(() => {});
    fourth.goodbye(GoodbyeReason.REFUSED, expired);
    await assert.rejects(
      soon(read),
      (error) => error instanceof ServerError && error.code === "UNAUTHENTICATED",
    );
  });

  test("a session that ended ends what is followed", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client({ email: "ana@example.com", password: "correct horse" });
    const [following, line] = await follow(plant, client);
    plant.answer = () => refusal(401, ErrorCode.UNAUTHENTICATED, "the session was revoked");
    line.goodbye(GoodbyeReason.REVOKED);
    assert.deepEqual(await next(following), [20, false]);
    await assert.rejects(soon(following.next()), SessionEndedError);
    await assert.rejects(soon(following.next()), SessionEndedError);
    await assert.rejects(soon(client.write("/pump/start", true)), SessionEndedError);
  });

  test("a server that says nothing is taken for dead", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    client.read(7).catch(() => {});
    const line = await plant.nextLine();
    await line.hello();
    line.welcome(500);
    await line.asked("readValues");
    for (let count = 0; count < 8; count += 1) {
      line.say({ case: "ping", value: {} });
      assert.equal((await line.hear())?.case, "pong");
      await sleep(300);
    }
    const begun = performance.now();
    await plant.enter();
    assert(performance.now() - begun > 800);
  });

  test("a server that is starting is waited for", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const beginning = client.follow(7);
    const starting = await plant.nextLine();
    await starting.hello();
    starting.goodbye(GoodbyeReason.UNAVAILABLE, { code: ErrorCode.UNAVAILABLE, message: "it is starting" });
    const [line] = await plant.enter();
    const [early] = await line.asked("subscribe");
    line.refuse(early, ErrorCode.UNAVAILABLE, { retryable: true, retryAfterMs: 50 });
    await line.unsubscribed();
    const [id] = await line.asked("subscribe");
    line.open(id, [[7, 1]]);
    assert.deepEqual(await next(await soon(beginning)), [1, true]);
  });

  test("following begins in time or not at all", async (t) => {
    const plant = await Plant.start(t);
    const client = await plant.client();
    const beginning = client.follow(7, { giveUpAfter: 1_000 });
    beginning.catch(() => {});
    const [line] = await plant.enter();
    const [id] = await line.asked("subscribe");
    await assert.rejects(soon(beginning), NoAnswerError);
    // It opens late, when nobody wants it.
    line.open(id, [[7, 1]]);
    await line.unsubscribed();
  });
});
