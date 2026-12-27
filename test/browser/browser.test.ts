// What a page of the server does, in a real browser.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fromBinary } from "@bufbuild/protobuf";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright-core";
import {
  ChangePasswordResponseSchema,
  LoginRequestSchema,
} from "../../dist/generated/lirays/v1/auth_service_pb.js";
import { ErrorCode } from "../../dist/generated/lirays/v1/error_pb.js";
import { ClientKind, GoodbyeReason } from "../../dist/generated/lirays/v1/live_pb.js";
import type { Following } from "../../dist/index.js";
import { type Asked, message, Plant, refusal, soon } from "../plant.ts";

type Lirays = typeof import("../../dist/index.js");

declare global {
  // What the page of the tests has.
  var lirays: Lirays;
  var client: Awaited<ReturnType<Lirays["connect"]>>;
  var line: Following;
}

let browser: Browser;
let script: string;

before(async () => {
  const built = await build({
    stdin: { contents: 'export * from "lirays";', resolveDir: import.meta.dirname },
    bundle: true,
    format: "iife",
    globalName: "lirays",
    platform: "browser",
    write: false,
  });
  script = built.outputFiles[0]?.text ?? "";
  // The Chrome of this computer, or the Chromium that CI installs.
  const channel = process.env.CI ? {} : { channel: "chrome" };
  browser = await chromium.launch(channel);
});

after(() => browser?.close());

const page = ({ path }: Asked) => {
  const html = "<!doctype html><title>Plant</title><script src=/lirays.js></script>";
  switch (path) {
    case "/":
      return [200, { "content-type": "text/html" }, html] as const;
    case "/lirays.js":
      return [200, { "content-type": "text/javascript" }, script] as const;
    default:
      return undefined;
  }
};

/** A page of the server, where a person logs in. */
async function open(plant: Plant): Promise<Page> {
  plant.answer = page;
  const context = await browser.newContext();
  const opened = await context.newPage();
  await opened.goto(plant.address);
  return opened;
}

const logIn = (page: Page) =>
  page.evaluate(async () => {
    const person = { email: "ana@example.com", password: "correct horse" };
    globalThis.client = await lirays.connect(location.origin, person);
  });

/** The name of the error of a login with the session of the browser, if there is any. */
const goOn = (page: Page) =>
  page.evaluate(async () => {
    try {
      globalThis.client = await lirays.connect(location.origin, "session");
      return undefined;
    } catch (error) {
      return (error as Error).name;
    }
  });

const next = (page: Page) =>
  page.evaluate(async () => {
    const { value } = await line.next();
    return value?.type === "update" ? [value.value?.data, value.isCurrent] : value?.type;
  });

test("a page logs in with a cookie, and survives a cut", async (t) => {
  const plant = await Plant.start(t);
  const page = await open(plant);
  await logIn(page);
  const login = fromBinary(LoginRequestSchema, plant.asked("login")[0]?.body ?? new Uint8Array());
  assert.equal(login.client, ClientKind.WEB);
  assert.equal(await page.evaluate(() => document.cookie), "");

  const following = page.evaluate(async () => {
    globalThis.line = await client.follow("/temperature");
  });
  const [cut, hello] = await plant.enter();
  assert.equal(hello.accessToken, "");
  assert.match(cut.headers.cookie ?? "", /access-1/);
  assert.equal(cut.headers.origin, plant.address);
  const [id] = await cut.asked("subscribe");
  cut.open(id, [[7, 20]]);
  await soon(following);
  assert.deepEqual(await soon(next(page)), [20, true]);

  const stored = page.evaluate(async () => (await client.write("/pump/speed", 50)).seq);
  const [, { writeId }] = await cut.asked("writeValues");
  cut.cut();
  assert.deepEqual(await soon(next(page)), [20, false]);
  const [line] = await plant.enter();
  const [again, { ids }] = await line.asked("subscribe");
  assert.deepEqual(ids, [7n]);
  line.open(again, [[7, 30]]);
  const [write, { writeId: number }] = await line.asked("writeValues");
  assert.equal(number, writeId);
  line.stored(write, 9);
  assert.equal(await soon(stored), 9);
  assert.deepEqual(await soon(next(page)), [30, true]);

  // A server that says nothing is dead, although the browser says nothing of it.
  line.cut();
  const silent = await plant.nextLine();
  await silent.hello();
  silent.welcome(100);
  await plant.enter();
  await page.context().close();
});

test("a page goes on with the session of before, and only with its own", async (t) => {
  const plant = await Plant.start(t);
  const page = await open(plant);
  assert.equal(await goOn(page), "SessionEndedError");
  await logIn(page);
  await page.reload();
  assert.equal(await goOn(page), undefined);
  const write = page.evaluate(() => client.write("/pump/speed", 50).catch((error: Error) => error.name));
  const [line] = await plant.enter();
  await line.asked("writeValues");

  // Somebody else logs in on another page, which changes the cookie of this one.
  plant.account = 2n;
  line.goodbye(GoodbyeReason.REVOKED);
  assert.equal(await soon(write), "WriteUnknownError");
  assert(await plant.isLeftAlone(1_500), "it goes on as somebody else");
  await page.context().close();
});

test("a new password does not end what the page follows", async (t) => {
  const plant = await Plant.start(t);
  const page = await open(plant);
  await logIn(page);
  const following = page.evaluate(async () => {
    globalThis.line = await client.follow("/temperature");
  });
  const [line] = await plant.enter();
  const [id] = await line.asked("subscribe");
  line.open(id, [[7, 20]]);
  await soon(following);

  // The session of before ends, and the page knows it before it has the next one.
  let isEnded = false;
  plant.answer = async ({ path, proof }) => {
    if (path.endsWith("/password")) {
      isEnded = true;
      line.goodbye(GoodbyeReason.REVOKED);
      await sleep(300);
      const session = { accessToken: "", refreshToken: "", expiresUs: 0n };
      const [status, headers, body] = message(200, ChangePasswordResponseSchema, { session });
      const cookie = "__Host-lirays=another; Path=/; Secure; HttpOnly; SameSite=Strict";
      return [status, { ...headers, "set-cookie": cookie }, body];
    }
    const isOld = isEnded && proof !== "another";
    return isOld ? refusal(401, ErrorCode.UNAUTHENTICATED, "it ended") : undefined;
  };
  const changed = page.evaluate(() => client.changePassword("correct horse", "battery staple"));
  const [again, hello] = await plant.enter();
  assert.equal(hello.accessToken, "");
  assert.match(again.headers.cookie ?? "", /another/);
  await soon(changed);
  await page.context().close();
});

test("a session that Hello finds ended is not tried without end", async (t) => {
  const plant = await Plant.start(t);
  const page = await open(plant);
  await logIn(page);
  const read = page.evaluate(() => client.read(7).catch((error: Error) => error.name));
  for (let count = 0; count < 2; count += 1) {
    const line = await plant.nextLine();
    await line.hello();
    line.goodbye(GoodbyeReason.REFUSED, { code: ErrorCode.UNAUTHENTICATED, message: "it ended" });
  }
  assert.equal(await soon(read), "ServerError");
  await page.context().close();
});

test("a page of another place is told why it cannot connect", async (t) => {
  const [plant, other] = [await Plant.start(t), await Plant.start(t)];
  const page = await open(other);
  const why = await page.evaluate(async (address) => {
    const connected = lirays.connect(address, { token: "token" });
    return connected.then(String, (error: Error) => `${error.name}: ${error.message}`);
  }, plant.address);
  assert.match(why, /^NotConnectedError: .*`http.allowed_sites`.* has "http:\/\/localhost/);
  const driver = await page.evaluate(async (address) => {
    const connected = lirays.connectDriver(address, { token: "token" });
    return connected.then(String, (error: Error) => `${error.name}: ${error.message}`);
  }, plant.address);
  assert.match(driver, /^InvalidError: a driver runs in Node.js/);
  await page.context().close();
});

test("a page of another place that is allowed works with its token, and without cookies", async (t) => {
  const [plant, other] = [await Plant.start(t), await Plant.start(t)];
  const page = await open(other);
  plant.allow(other.address);
  const following = page.evaluate(async (address) => {
    globalThis.client = await lirays.connect(address, { token: "token" });
    globalThis.line = await client.follow("/temperature");
  }, plant.address);
  const [line, hello] = await plant.enter();
  assert.equal(hello.accessToken, "access-1");
  assert.equal(hello.client, ClientKind.SDK);
  assert.equal(line.headers.origin, other.address);
  const [id] = await line.asked("subscribe");
  line.open(id, [[7, 20]]);
  await soon(following);
  assert.deepEqual(await soon(next(page)), [20, true]);
  await page.context().close();
});
