# cokuyo-js: instructions for agents

This repository holds the official JavaScript and TypeScript SDK of Cokuyo, the package
`cokuyo` on npm. It is open source under the MIT license.

## Layout

```
proto/               the definitions of the protocol: a submodule, pinned to a release
scripts/generate.js  writes src/generated from them, at each build
src/index.ts         what programs may use
src/client.ts        connect and Client
src/driver.ts        connectDriver and Driver, the program of an External driver
src/commands.ts      what a driver takes to its device, and how it answers
src/auth.ts          logging in and sessions, with a token or with the cookie of a browser
src/api.ts           `cokuyo/api`: every service and message of the protocol
src/calls.ts         the calls of a service
src/rest.ts          the request channel; its paths come from the definitions
src/values.ts        values and news, and how they are on the wire
src/history.ts       the past values, and their download
src/alarms.ts        the alarms that need attention, and what is done with them
src/errors.ts        the errors
src/following.ts     what a program iterates
src/live/            the live channel
  live.ts            keeps the connection and connects again
  socket.ts          one connection, from Hello to Goodbye
  publisher.ts       what a driver publishes, numbered so that nothing is stored twice
  latest.ts every.ts alarms.ts commands.ts   what each kind of subscription does with its news
src/websocket/       the WebSocket of a browser, and that of Node.js
test/plant.ts        a simulated server, which a test can cut
test/browser/        tests in a real browser
examples/            programs that connect to a real server
```

## Rules

- What the SDK promises is in the README, under "When the connection is lost". A change
  there needs a test that cuts the connection. `cokuyo-rust` promises the same.
- A write that the server refused is never sent again. A write whose answer never came is
  never reported as done, or as not done.
- A write is given up by the clock of the wall too. The other clock stops while a computer
  sleeps, and an old order would be sent when it wakes up.
- What a driver publishes is numbered, and sent again in its order. It is never reported as
  stored, or as not stored, when nobody knows. A driver that was replaced never connects again.
- In a browser, each new connection checks that the cookie is still of the same account.
- The same code is for Node.js and for browsers. What differs is in `src/websocket`.
- An error reaches the program, or is documented as ignored. There are no silent errors.
- Tokens and passwords are never logged or shown.
- Generated code is never committed.
- A dependency needs a good reason: it is downloaded by every page.
- Every public item has a documentation comment. Other comments are few, for what is not
  obvious.
- Nothing here may depend on private Cokuyo code. Keep private details out of files, issues
  and pull requests: this repository is public.
- Write everything in English.

## Releasing

1. In a pull request, change the version with `npm version <version> --no-git-tag-version`,
   and add it to `CHANGELOG.md`.
2. Once it is merged, push the tag `v<version>` on that commit of `main`.
   `.github/workflows/publish.yml` checks it, tests it and publishes it on npm.

A version that is published cannot be changed, and its number cannot be used again.

## Checking locally

```sh
git submodule update --init
npm ci
npm run build
npm run check
npm test
npm run test:browser    # needs Google Chrome
```

`npx biome check --write` formats the code.

On GitHub, the Mac of the tests has an Intel processor. Run them also on one with Apple
silicon before a pull request is merged.
