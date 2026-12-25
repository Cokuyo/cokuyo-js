# Changelog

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
