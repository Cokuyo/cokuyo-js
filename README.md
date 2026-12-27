# lirays

The JavaScript and TypeScript SDK of [LiRAYS Scada](https://github.com/LiRAYS-Automation), a SCADA
platform. It follows, reads and writes the variables of a plant, and gives their history. In
Node.js, it also connects a machine or a system of your own as a driver.

```sh
npm install lirays
```

```js
import { connect } from "lirays";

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

It does the same as the [Rust SDK](https://github.com/LiRAYS-Automation/lirays-rust) when the network
fails. Until version 1.0, anything may change.

It needs Node.js 22 or later, or a browser of today, and it is an ES module.

## A driver of your own

A program that reads a machine or a system by itself registers as an **External driver** in
LiRAYS, which gives it a token. It uses only the variables in the table of that driver, and it
runs in Node.js: a page would show its token to whoever opens it.

```js
import { connectDriver } from "lirays";

const oven = await connectDriver("https://planta-norte", { token });
await oven.publish("/north/oven/temperature", 21.5);

// What people and other programs write, to take it to the device.
for await (const news of await oven.commands("/north/oven/target")) {
  if (news.type === "command") {
    try {
      await heatTo(news.value.data);
      await news.applied();
    } catch (error) {
      await news.failed(error);
    }
  }
}
```

- While the program is away, its variables are marked as not trusted, and whoever writes one
  that it takes to the device is told at once.
- `publishAll` gives up to 10,000 values at once, which is the fast way.
- `setQuality` marks some variables when the device does not answer.
- `publish(..., { isLate: true })` gives old values, which only go to the history.
- A driver has one program at a time. When another one connects with the same token, this one
  gets a `ReplacedError` and does not try again.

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
- **What a driver publishes** is sent again for 10 seconds, or for as long as the program
  says. It is stored in order and never twice. Then the driver gives back the quality that its
  variables had, and takes its commands again.

To go on after a restart of the program, keep `lastSeq` with your own data and give it to
`followEvery(..., { after: lastSeq })`. The SDK keeps nothing on disk.

To show how the connection is, look at `plant.connection`, or give `connect` a function:
`connect(address, login, { onConnection: ({ state }) => console.log(state) })`.

## In a browser

In the pages of the server itself, a person logs in:

```js
const plant = await connect(location.origin, { email, password });
// Later, or in another tab: with the session that is already there.
const same = await connect(location.origin, "session");
```

The session is in a cookie that no code of the page can read. It lasts until
`plant.logOut()`, or until the server ends it.

### In a page of another site

A portal of your own, on its own address, can show the plant too:

1. Whoever maintains the server adds the site to its settings file, and restarts it. It is
   exactly what the browser shows, without a path. It is `https`, or `http://localhost` to try
   it.

   ```yaml
   http:
     allowed_sites: [https://portal.example.com]
   ```

2. The page connects with the token of a service account: `connect(address, { token })`. It
   cannot log in with an email, and it never uses the session that somebody has open in LiRAYS.

**Whoever opens the page can read its token**, and do with it all that its role allows. Give it
a role that only views what the page shows.

[examples/page.html](https://github.com/LiRAYS-Automation/lirays-js/blob/main/examples/page.html) is a
whole page to copy, which needs nothing installed.

When it cannot connect, the browser does not say why. Look at three things:

- **The certificate.** Open the address of the server in the same browser. If it warns, that
  computer does not trust the server yet, and the page cannot ask you about it.
- **The site**, in `allowed_sites`. `https://portal.example.com` and
  `https://www.portal.example.com` are two.
- **The local network.** For a page of the internet that reaches a server of the plant, Chrome
  asks the person whether the site may look for devices of the local network. If they said no,
  they can change it in the settings of the site, at the left of the address.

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
gateways and settings, with the services and the messages of `lirays/api`:

```js
import { NamespaceService } from "lirays/api";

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

An integer of LiRAYS has 64 bits. It is a `number`, or a `bigint` when it is beyond
`Number.MAX_SAFE_INTEGER`, where a `number` would be another one. Every time and wait is in
milliseconds.

## Examples

They read the address and the token from `LIRAYS_ADDRESS` and `LIRAYS_TOKEN`.

```sh
node examples/watch.js /north/line1/temperature
node examples/write.js /north/pump1/speed 1200
node examples/count.js /north/line1/boxes
node examples/alarms.js /north
```

`driver.js` is a simulated oven, whose token is that of an External driver with
`/north/oven/temperature` and `/north/oven/target` in its table:

```sh
node examples/driver.js /north/oven
```

## License

MIT; see [LICENSE](https://github.com/LiRAYS-Automation/lirays-js/blob/main/LICENSE). The files of
`dist/generated/google` are of Google, under the Apache 2.0 license; see
[LICENSE-APACHE](https://github.com/LiRAYS-Automation/lirays-js/blob/main/LICENSE-APACHE).
