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
