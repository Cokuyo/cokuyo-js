// The rest of the API: where each part of a request goes.
import assert from "node:assert/strict";
import test from "node:test";
import { fromBinary } from "@bufbuild/protobuf";
import {
  BuiltInRole,
  ChangePreferencesRequestSchema,
  ChangePreferencesResponseSchema,
  DeleteRoleResponseSchema,
  EditNamespaceRequestSchema,
  EditNamespaceResponseSchema,
  ErrorCode,
  ErrorReason,
  ErrorSchema,
  FindVariablesResponseSchema,
  GetCurrentAccountResponseSchema,
  GetViewResponseSchema,
  ImportNamespaceResponseSchema,
  NamespaceService,
  RolesService,
  TenantAction,
  Theme,
  UpdateUserRequestSchema,
  UpdateUserResponseSchema,
  UsersService,
  VariableOrder,
  VariableState,
  ViewsService,
} from "../dist/api.js";
import { ClosedError, InvalidError, NotUnderstoodError, ServerError } from "../dist/index.js";
import { type Asked, message, Plant, soon } from "./plant.ts";

const last = (plant: Plant) => plant.requests.at(-1) as Asked;

test("a request goes in the query, with what is inside another message", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () => message(200, FindVariablesResponseSchema, { ids: [7n, 9n], total: 40 });
  const tree = client.api(NamespaceService);
  const found = await soon(
    tree.findVariables({
      folder: { folder: { case: "path", value: "/north & south" } },
      recursive: true,
      states: [VariableState.BAD, VariableState.EMPTY],
      order: VariableOrder.TIME,
      limit: 2,
    }),
  );
  assert.deepEqual([found.ids, found.total], [[7n, 9n], 40]);
  const { method, path, headers } = last(plant);
  const url = new URL(path, "http://plant");
  assert.deepEqual([method, url.pathname], ["GET", "/api/v1/namespace/find"]);
  assert.deepEqual(
    [...url.searchParams],
    [
      ["folder.path", "/north & south"],
      ["recursive", "true"],
      ["states", "VARIABLE_STATE_BAD"],
      ["states", "VARIABLE_STATE_EMPTY"],
      ["order", "VARIABLE_ORDER_TIME"],
      ["limit", "2"],
    ],
  );
  assert.equal(headers.authorization, "Bearer access-1");
});

test("what goes in the path is not in the query, even in a read", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () => message(200, GetViewResponseSchema, { linked: [{ id: 9n, name: "B" }] });
  const views = client.api(ViewsService);
  const { view, linked } = await soon(views.getView({ id: 7n, knownRevision: 12n }));
  assert.equal(view, undefined, "it is still the same");
  assert.equal(linked[0]?.name, "B");
  assert.equal(last(plant).path, "/api/v1/views/7?known_revision=12");
});

test("an id goes in the path, and the rest in the body", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () => message(200, DeleteRoleResponseSchema, {});
  await soon(client.api(RolesService).deleteRole({ id: 7n }));
  assert.deepEqual([last(plant).method, last(plant).path], ["DELETE", "/api/v1/roles/7"]);
  assert.equal(last(plant).body.length, 0);

  plant.answer = () => message(200, UpdateUserResponseSchema, {});
  await soon(client.api(UsersService).updateUser({ id: 8n, name: "Luis" }));
  assert.deepEqual([last(plant).method, last(plant).path], ["PATCH", "/api/v1/users/8"]);
  assert.equal(fromBinary(UpdateUserRequestSchema, last(plant).body).name, "Luis");

  plant.answer = () => message(200, EditNamespaceResponseSchema, { seq: 5n });
  const folder = { case: "createFolder", value: { name: "north" } } as const;
  await soon(client.api(NamespaceService).editNamespace({ edits: [{ edit: folder }] }));
  assert.equal(last(plant).path, "/api/v1/namespace/edit");
  const { edits } = fromBinary(EditNamespaceRequestSchema, last(plant).body);
  assert.equal(edits[0]?.edit.case, "createFolder");

  const requests = plant.requests.length;
  await assert.rejects(soon(client.api(RolesService).deleteRole({})), InvalidError);
  assert.equal(plant.requests.length, requests, "without an id, nothing is asked");
});

test("a YAML is a whole body", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const tree = client.api(NamespaceService);
  plant.answer = () => message(200, ImportNamespaceResponseSchema, { folders: 1 });
  const yaml = "bombeo_ñ:\n";
  const checked = await soon(tree.importNamespace({ folder: "/north", yaml, onlyCheck: true }));
  assert.equal(checked.folders, 1);
  const { path, headers, body } = last(plant);
  assert.equal(headers["content-type"], "application/yaml");
  assert.equal(Buffer.from(body).toString(), yaml);
  assert.equal(path, "/api/v1/namespace/import?folder=%2Fnorth&only_check=true");

  plant.answer = () => [200, { "content-type": "application/yaml" }, yaml];
  assert.equal((await soon(tree.exportNamespace({}))).yaml, yaml);
  await assert.rejects(soon(tree.browse({})), NotUnderstoodError);
});

test("a refusal says its reason", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  const refuse = (reason: number, details: Record<string, string>) => () =>
    message(400, ErrorSchema, { code: ErrorCode.INVALID_REQUEST, message: "no", reason, details });
  const asked = async () => {
    const error = await soon(client.api(NamespaceService).browse({})).catch((error) => error);
    assert(error instanceof ServerError);
    return [error.reason, error.details];
  };
  plant.answer = refuse(ErrorReason.TOO_DEEP, { most: "32" });
  assert.deepEqual(await asked(), ["TOO_DEEP", { most: "32" }]);
  plant.answer = refuse(ErrorReason.UNSPECIFIED, {});
  assert.deepEqual(await asked(), [undefined, {}]);
  plant.answer = refuse(9_999, {});
  assert.deepEqual(await asked(), [undefined, {}], "of a newer server");
});

test("a person chooses how to see it", async (t) => {
  const plant = await Plant.start(t);
  const client = await plant.client();
  plant.answer = () =>
    message(200, GetCurrentAccountResponseSchema, {
      account: 3n,
      name: "Ana",
      tenantName: "North plant",
      email: "ana@example.com",
      roles: [
        { role: { case: "builtIn", value: BuiltInRole.OPERATOR } },
        { role: { case: "custom", value: "Night shift" } },
      ],
      permissions: { tenant: [TenantAction.VIEWS, TenantAction.AUDIT, 99 as TenantAction] },
      preferences: { language: "es", theme: Theme.DARK },
      passwordLength: 12,
      loginWays: { hasPassword: true, providers: [{ id: 5n, email: "ana@gmail.example" }, { id: 6n }] },
      mustAddSecondFactor: true,
      screen: { id: 9n, name: "Control room 1", taken: true, endsUs: 1_700_000_000_000_000n },
    });
  assert.deepEqual(await soon(client.account()), {
    id: 3,
    name: "Ana",
    tenantName: "North plant",
    mustChangePassword: false,
    mustAddSecondFactor: true,
    loginWays: {
      hasPassword: true,
      hasSecondFactor: false,
      hasPin: false,
      recoveryCodesLeft: 0,
      providers: [
        { id: 5, email: "ana@gmail.example" },
        { id: 6, email: undefined },
      ],
    },
    email: "ana@example.com",
    roles: [{ builtIn: "OPERATOR" }, { name: "Night shift" }],
    actions: ["views", "audit"],
    folderActions: [],
    preferences: { language: "es", theme: "dark" },
    passwordLength: 12,
    screen: { id: 9, name: "Control room 1", endsAt: new Date(1_700_000_000_000) },
  });

  plant.answer = () => message(200, ChangePreferencesResponseSchema, {});
  const chosen = async () => {
    const { path, body } = last(plant);
    assert.equal(path, "/api/v1/auth/preferences");
    return fromBinary(ChangePreferencesRequestSchema, body).preferences;
  };
  await soon(client.changePreferences({ language: "en", theme: "light" }));
  assert.deepEqual([(await chosen())?.language, (await chosen())?.theme], ["en", Theme.LIGHT]);
  await soon(client.changePreferences({}));
  assert.deepEqual([(await chosen())?.language, (await chosen())?.theme], [undefined, Theme.UNSPECIFIED]);
  await assert.rejects(soon(client.changePreferences({ theme: "blue" as "dark" })), InvalidError);

  client.close();
  await assert.rejects(soon(client.api(NamespaceService).browse({})), ClosedError);
});
