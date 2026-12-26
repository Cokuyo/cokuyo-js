# cokuyo

The JavaScript and TypeScript SDK of [Cokuyo](https://github.com/Cokuyo), a SCADA
platform. It follows, reads and writes the variables of a plant, and gives their history.

```sh
npm install cokuyo
```

```js
import { connect } from "cokuyo";

const plant = await connect("https://planta-norte", { token });

await plant.write("/north/pump1/start", true);
const { value } = await plant.read("/north/line1/temperature");
console.log(value?.data);

for await (const news of await plant.follow(["/north/line1/temperature"])) {
  if (news.type === "update") {
    console.log(news.name, news.value?.data, "up to date:", news.isCurrent);
  } else {
    console.log(news.name, "is no longer followed:", news.error.message);
  }
}
```

It does the same as the [Rust SDK](https://github.com/Cokuyo/cokuyo-rust) when the network
fails. The administration of a plant (its tree, users and roles) is not in it yet. Until
version 1.0, anything may change.

It needs Node.js 22 or later, or a browser of today, and it is an ES module.

## When the connection is lost

The SDK connects again by itself, first after about a second and then less often, up to
every 30 seconds.

- **What is followed** goes on. Meanwhile each value is marked as not current. `follow`
  then gives what each variable has now, and `followEvery` gives the changes that were
  missed, in order and only once.
- **The alarms** go on too, and only what is different after the cut is told.
- **A write without an answer** is sent again for 10 seconds, or for as long as the
  program says, up to 10 minutes. The server knows it by its number, so it is never done
  twice. After that it is a `WriteUnknownError`: it may be done or not.
- **A write that the server refused** is never sent again by itself. After an order of 50
  and another of 60, a late 50 would win.

To go on after a restart of the program, keep `lastSeq` with your own data and give it to
`followEvery(..., { after: lastSeq })`. The SDK keeps nothing on disk.

To show how the connection is, look at `plant.connection`, or give `connect` a function:
`connect(address, login, { onConnection: ({ state }) => console.log(state) })`.

## In a browser

It works in the pages that the server itself serves. A server refuses those of any other
site.

```js
const plant = await connect(location.origin, { email, password });
// Later, or in another tab: with the session that is already there.
const same = await connect(location.origin, "session");
```

The session is in a cookie that no code of the page can read. It lasts until
`plant.logOut()`, or until the server ends it.

## The alarms

```js
const alarms = await plant.followAlarms("/north", { minPriority: "high" });
for await (const { changed, isCurrent } of alarms) {
  console.log(alarms.list.length, "need attention", isCurrent ? "" : "(no connection)");
  for (const { priority, message } of changed) {
    console.log(priority, message);
  }
}
```

The first news have the whole list, and the next ones what changes. `list` has all of them,
the most urgent first. Those that are shelved or out of service come only with
`withHidden: true`.

```js
await plant.acknowledge(alarm, { comment: "On my way" });
await plant.shelve(alarm, { duration: 3_600_000, reason: "Cleaning the sensor" });
```

An acknowledgement is of what the person saw: if the alarm became active again after that,
it is refused with `"CONFLICT"`. An `AlarmsError` says which alarms were refused and why;
the others are done. `unshelve`, `takeOutOfService` and `putBackInService` do the rest.

## The history

```js
// What each hour was like, since the first of December at the plant.
const { series } = await plant.history("/north/pump1/speed", { from: "2026-12-01", every: "1h" });

// The same as a file, in Node.js.
const file = await plant.downloadHistory("/north/pump1/speed", { from: "2026-12-01", every: "1h" });
await writeFile("december.csv", file);
```

Without `every`, `history` gives what a chart needs: each value of the variables that have
few, and intervals of the others. `historyValues` gives each one, in pages. When a download
is cut, reading it fails, so a part of the file is never taken for the whole.

## What happened

```js
const writes = await plant.events({ kinds: ["write"], path: "/north", from: "2026-12-01" });
for (const { time, author, path, before, after } of writes) {
  console.log(time, author.name, path, before, "->", after);
}

const { problem, last } = await plant.verifyEvents("audit");
```

The newest come first, 100 unless `limit` says another number. `eventPages` gives all of
them and `downloadEvents` a file. The account gets only what it may read: writes, changes
of the configuration and logins need the permission `Audit`. With it, `eventAuthors` says who
can be looked for with `account` and `integration`.

`verifyEvents` checks that nobody changed or took out an entry. Keep `last` somewhere
outside the server and give it back the next time: then not even whoever can write on its
disk can make up another trail.

## The rest of the API

`plant.api` has the tree of variables, users, roles, service accounts, integrations, plant
gateways and settings, with the services and the messages of `cokuyo/api`:

```js
import { NamespaceService } from "cokuyo/api";

const tree = plant.api(NamespaceService);
const { ids, total } = await tree.findVariables({ recursive: true, text: "pump3 temperature" });
const { created } = await tree.editNamespace({
  edits: [{ edit: { case: "createFolder", value: { name: "north" } } }],
});
```

The messages are those of the protocol: ids are `bigint`, and times are in microseconds. Each
call is sent once, so if the connection fails, what was asked may be done or not.

A `ServerError` has the explanation of the server in English. To explain it in another
language, use its `reason`, such as `"NAME_TAKEN"`, and its `details`. Many of those without
a reason come already in Spanish, in `translations.es`.

## Whom to trust

A browser trusts what its system trusts. Node.js brings a list of its own, and a server at
a plant often has its own certificate. Give Node.js the authority of the plant when the
program starts:

```sh
NODE_EXTRA_CA_CERTS=plant.crt node program.js
```

Or, if the authority is installed in the system, `node --use-system-ca program.js`.

## Numbers

An integer of Cokuyo has 64 bits. It is a `number`, or a `bigint` when it is beyond
`Number.MAX_SAFE_INTEGER`, where a `number` would be another one. Every time and wait is in
milliseconds.

## Examples

They read the address and the token from `COKUYO_ADDRESS` and `COKUYO_TOKEN`.

```sh
node examples/watch.js /north/line1/temperature
node examples/write.js /north/pump1/speed 1200
node examples/count.js /north/line1/boxes
node examples/alarms.js /north
```

## License

MIT; see [LICENSE](https://github.com/Cokuyo/cokuyo-js/blob/main/LICENSE). The files of
`dist/generated/google` are of Google, under the Apache 2.0 license; see
[LICENSE-APACHE](https://github.com/Cokuyo/cokuyo-js/blob/main/LICENSE-APACHE).
