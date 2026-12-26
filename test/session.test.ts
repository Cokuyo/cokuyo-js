// Logging in, keeping the session, and the request channel.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { fromBinary } from "@bufbuild/protobuf";
import {
  AuthService,
  GetLoginOptionsResponseSchema,
  LoginRequestSchema,
} from "../dist/generated/cokuyo/v1/auth_service_pb.js";
import { ErrorCode, ErrorSchema } from "../dist/generated/cokuyo/v1/error_pb.js";
import {
  apiWithoutLogin,
  ClosedError,
  connect,
  InvalidError,
  NotConnectedError,
  NotUnderstoodError,
  ServerError,
  SessionEndedError,
} from "../dist/index.js";
import { serverUrl } from "../dist/rest.js";
import { message, Plant, refusal, sleep, soon } from "./plant.ts";

const PERSON = { email: "ana@example.com", password: "correct horse" };

test("a token that is refused is changed for another once", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const refused = refusal(401, ErrorCode.UNAUTHENTICATED, "it expired");
  plant.answer = ({ path, proof }) => (path.endsWith("/me") && proof === "access-1" ? refused : undefined);
  assert.deepEqual(await soon(client.account()), {
    id: 1,
    name: "Ana",
    tenantName: "North plant",
    mustChangePassword: false,
    mustAddSecondFactor: false,
    loginWays: undefined,
    email: undefined,
    roles: [],
    actions: [],
    folderActions: [],
    preferences: {},
    passwordLength: 0,
    screen: undefined,
  });
  const proofs = () => plant.asked("me").map(({ proof }) => proof);
  assert.deepEqual(proofs(), ["access-1", "access-2"]);

  plant.answer = ({ path }) => (path.endsWith("/me") ? refused : undefined);
  await assert.rejects(
    soon(client.account()),
    (error) => error instanceof ServerError && error.code === "UNAUTHENTICATED",
  );
  assert.deepEqual(proofs(), ["access-1", "access-2", "access-2", "access-3"]);
});

test("many at once ask for the next session only once", async (t) => {
  const plant = await Plant.start(t);
  plant.tokensLast = 0;
  const client = await plant.client(PERSON);
  plant.tokensLast = 900_000;
  await soon(Promise.all(Array.from({ length: 20 }, () => client.account())));
  assert.equal(plant.asked("refresh").length, 1);
});

test("a person with a second factor gives its code", async (t) => {
  const plant = await Plant.start(t);
  await plant.client({ ...PERSON, code: "123456" });
  const sent = () => fromBinary(LoginRequestSchema, plant.asked("login")[0]?.body ?? new Uint8Array());
  assert.deepEqual([sent().password, sent().code], [PERSON.password, "123456"]);
});

test("what needs no login is asked without one", async (t) => {
  const plant = await Plant.start(t);
  plant.answer = ({ path, proof }) =>
    path.endsWith("/options") && proof === ""
      ? message(200, GetLoginOptionsResponseSchema, { providers: [{ id: 5n, name: "Google" }] })
      : undefined;
  const auth = apiWithoutLogin(plant.address, AuthService);
  const { providers } = await soon(auth.getLoginOptions({}));
  assert.equal(providers[0]?.name, "Google");
  await assert.rejects(soon(auth.getCurrentAccount({})), ServerError);
});

test("a session that ended needs another login", async (t) => {
  const plant = await Plant.start(t);
  plant.tokensLast = 0;
  const client = await plant.client(PERSON);
  plant.answer = ({ path }) =>
    path.endsWith("/refresh") ? refusal(401, ErrorCode.UNAUTHENTICATED, "the session ended") : undefined;
  await assert.rejects(soon(client.account()), SessionEndedError);
});

test("a new password gives a new session", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client(PERSON);
  await soon(client.changePassword("correct horse", "battery staple"));
  await soon(client.account());
  assert.equal(plant.asked("me")[0]?.proof, "access-2");

  // A wrong password is not a token that ended, so it is tried only once.
  const target = { case: "field", value: "old_password" } as const;
  plant.answer = ({ path }) =>
    path.endsWith("/password")
      ? message(401, ErrorSchema, { code: ErrorCode.UNAUTHENTICATED, message: "it is another", target })
      : undefined;
  await assert.rejects(soon(client.changePassword("wrong", "other")), ServerError);
  assert.equal(plant.asked("password").length, 2);
});

test("nobody can go on after logging out", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client(PERSON);
  plant.answer = () => refusal(503, ErrorCode.UNAVAILABLE, "not now");
  await assert.rejects(soon(client.logOut()), ServerError);
  plant.answer = () => undefined;
  await soon(client.logOut());
  assert.equal(plant.asked("logout").at(-1)?.proof, "access-1");
  await assert.rejects(client.account(), ClosedError);
  await assert.rejects(client.read(7), ClosedError);
});

test("what the server refuses is told whole", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () =>
    message(409, ErrorSchema, {
      code: ErrorCode.ALREADY_EXISTS,
      message: "there is one already",
      target: { case: "field", value: "name" },
      retryable: true,
      retryAfterMs: 1_500,
      items: [{ position: 3, error: { code: ErrorCode.NOT_FOUND, message: "there is no such folder" } }],
    });
  await assert.rejects(soon(client.account()), (error) => {
    assert(error instanceof ServerError);
    assert.deepEqual(
      [error.code, error.target, error.retryAfter, error.isRetryable],
      ["ALREADY_EXISTS", "name", 1_500, true],
    );
    assert.equal(error.items[0]?.[1].code, "NOT_FOUND");
    assert.equal(
      error.message,
      "name: there is one already (ALREADY_EXISTS); item 3: there is no such folder (NOT_FOUND)",
    );
    return true;
  });
  // One of a newer server is a fault.
  plant.answer = () => refusal(418, 999 as ErrorCode, "something new");
  await assert.rejects(
    soon(client.account()),
    (error) => error instanceof ServerError && error.code === "INTERNAL",
  );
});

test("a server that is another thing is not understood", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  for (const [status, headers] of [
    [200, { "content-type": "text/html" }],
    [502, { "content-type": "text/html" }],
    [307, { location: "/api/v1/auth/logout" }],
  ] as const) {
    plant.answer = () => [status, headers, "<h1>Hello</h1>"];
    await assert.rejects(soon(client.account()), NotUnderstoodError);
  }
  assert.equal(plant.asked("logout").length, 0);
});

test("a server that is not there is not connected", async (t) => {
  const plant = await Plant.start(t);
  plant.pause();
  await assert.rejects(
    soon(connect(plant.address, { token: "token" })),
    (error) => error instanceof NotConnectedError && error.message.includes("ECONNREFUSED"),
  );
});

test("an address is only that of a server", () => {
  for (const [address, url] of [
    ["planta-norte", "https://planta-norte/"],
    ["planta-norte:8443", "https://planta-norte:8443/"],
    ["https://10.0.0.7", "https://10.0.0.7/"],
    ["http://localhost:8080", "http://localhost:8080/"],
    ["http://[::1]:8080", "http://[::1]:8080/"],
  ] as const) {
    assert.equal(serverUrl(address).href, url);
  }
  for (const wrong of [
    "",
    "http://planta-norte",
    "ftp://planta-norte",
    "https://ana:secret@planta-norte",
    "https://planta-norte/scada",
    "https://planta-norte?tenant=2",
  ]) {
    assert.throws(() => serverUrl(wrong), InvalidError, wrong);
  }
});

test("only a browser has a session of before", async () => {
  await assert.rejects(connect("https://planta-norte", "session"), InvalidError);
});

test("a program ends once it closes its client, also when the server is dead", async (t) => {
  const plant = await Plant.start(t);
  const program = `
    import { connect } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const plant = await connect(${JSON.stringify(plant.address)}, { token: "token" });
    plant.write("/a", 1).catch((error) => console.log(error.name));
    process.stdin.once("data", () => { process.stdin.destroy(); plant.close(); });
  `;
  const running = promisify(execFile)(process.execPath, ["--input-type=module", "--eval", program]);
  const [line] = await plant.enter();
  await line.asked("writeValues");
  // It takes nothing more, nor says that it leaves.
  line.freeze();
  await sleep(50);
  running.child.stdin?.write("close\n");
  assert.equal((await soon(running, 5_000)).stdout, "WriteUnknownError\n");
});
