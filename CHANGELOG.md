# Changelog

## 0.9.0

- `UpdatesService`, in `lirays/api`: the newer versions of a server, asking for one, and updating
  its plant gateways one after another.

## 0.8.0

- It speaks the protocol `lirays.v1`, of LiRAYS Scada 0.9.
- `LiraysError` is what every error of the SDK extends.
- The examples read `LIRAYS_ADDRESS` and `LIRAYS_TOKEN`.

## 0.7.0

- `connectDriver`: the program of an External driver, in Node.js. It publishes values and
  qualities, also late ones, and takes to its device what others write. `ReplacedError` is for
  when another program takes its place.
- It works in the pages of other sites, when the server allows them in `http.allowed_sites`. If
  a page cannot connect, the error says what to look at. `examples/page.html` is one to copy.
- `MachineService`, in `cokuyo/api`: the settings of the machine of a server, without its
  secrets.
- `account` says what its roles allow in some folder, in `folderActions`, and a role comes with
  the path of each of its folders.
- `TryProfile`, in `ProfilesService`: what the steps of a conversion profile make of a value.
- `Plugin`, in `ListPlugins`, says how it works, in `guide`, and what its points can be, in `slots`.
- `exportTenant`: the whole tenant in one file.
- `ListPlugins` takes the `language` of the texts of the forms.
- `ServerError.translations`: the explanation of the server in other languages. What
  integrations, points, notifiers and gateways say of a failure has them too.
- `updateProvider`, in `ProvidersService`, takes another `clientId`.

## 0.6.0

- `connect` takes the `code` of the second factor of a person, when the server asks for one.
- `apiWithoutLogin`: the calls for whoever is not logged in, such as those of an invitation, of
  a forgotten password and of the login with another provider.
- `account` says how a person logs in, in `loginWays`, and whether they must add a second factor.
- `ProvidersService`, in `cokuyo/api`: the providers of single sign-on of a tenant.
- `ScreensService`, in `cokuyo/api`: the control room screens. `account` says in `screen` whether
  a browser is one, and until when its operator has it.
- `plant.api` and `cokuyo/api`: the rest of what a server does, such as finding, editing and
  importing variables, users, roles, integrations and settings. A folder and a variable say what
  the account may do there, in `actions`.
- `ViewsService`, in `cokuyo/api`: the views that the operators see, which of them use a
  variable, and the first one of each role.
- `GraphicsService`, in `cokuyo/api`: the images and the symbols that a tenant gives to its
  views. `plant.graphicFile` gives the file of one.
- `BackupsService`, in `cokuyo/api`: the copies of a server, and a whole tenant in one file.
- `isStill` of a view, for one where nothing moves.
- `Init`, in `cokuyo/api`, is the type of what a request may be written as.
- `account` also gives the email, the roles, what they allow on the tenant, the preferences
  and how long a new password must be. `changePreferences` chooses the language and the theme.
- The alarms and their events have what an automatic message says, in `automatic`, to write it
  in another language. An alarm says what the account may do with it, in `actions`, and
  `FollowingAlarms.longestShelving` for how long it can be shelved.
- `eventAuthors`: the accounts and the integrations whose events can be looked for.
- `ServerError.reason` and `details` say what exactly is wrong, for a program that explains
  it in another language.
- Fixed: a page that followed something while its person changed their password could lose
  the session.

## 0.5.0

- `followAlarms`: the alarms of a folder that need attention, kept up to date.
- `acknowledge`, `shelve`, `unshelve`, `takeOutOfService` and `putBackInService`.

## 0.4.0

- What happened in the plant, with the audit trail: `events`, `eventPages`, and
  `downloadEvents` as a CSV or Parquet file.
- `verifyEvents` checks that nobody changed a journal of events.

## 0.3.0

- What variables had in the past: `history` for a chart or by intervals, `historyValues`
  value by value, and `downloadHistory` as a CSV or Parquet file.

## 0.2.0

The same as 0.1.0. It is the first version that GitHub publishes, so npm shows from which
commit it was built.

## 0.1.0

The first version, for Node.js and for the pages of a server:

- Logging in with a service account, or as a person.
- Following the last value or every change of variables.
- Reading and writing.
