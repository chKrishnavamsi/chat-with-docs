# AI mistake log

Real mistakes made by the AI and caught by a test or a review: what was wrong, how it was caught,
the fix.

## 2026-12-10, Task 1: assumed PGlite undoes `SET SESSION AUTHORIZATION`

- Wrong: the builder's database tests switched to a non-superuser with `SET SESSION AUTHORIZATION`
  and used `RESET SESSION AUTHORIZATION` to switch back, assuming it behaves as in Postgres. PGlite
  0.6.3 silently stays on the other role.
- Caught: five tests failed on their first run against the implementation ("permission denied",
  and the app role reported as a member of the owning role). A small probe script confirmed it.
- Fix: the tests now name the superuser (`SET SESSION AUTHORIZATION postgres`). Product code was
  not affected; it only uses `SET LOCAL ROLE`.

## 2026-12-10, Task 1: pg transaction handle stayed open during COMMIT and ROLLBACK

- Wrong: the node-postgres adapter marked a transaction finished only after COMMIT or ROLLBACK had
  completed. A branch still running (an early `Promise.all` rejection, a timeout) could send a query
  meanwhile; it ran after the transaction as the owning role, able to see every user's rows.
- Caught: code review. The builder's test only queried after the transaction had fully ended.
- Fix: the handle is closed as soon as the callback settles. Tests query through it while COMMIT or
  ROLLBACK is in flight and expect rejection.

## 2026-12-10, Task 2: non-API 404s did not carry our security headers

- Wrong: the builder's catch-all 404 covered only `/api`. Other unknown paths fell through to
  Express's final handler, which replaces the Content-Security-Policy with its own.
- Caught: the header test for `/` failed on its first run against the implementation.
- Fix: the JSON 404 now covers every path, so each response keeps the app's headers.
