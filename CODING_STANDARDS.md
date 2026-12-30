# Coding standards

Read when reviewing a change. These are judgement calls; what a tool can decide is in `bun run check`.

## Deleting tests

A PR that deletes a test, or a case of one, says in its description which security or data-loss guard the test protected and what covers that guard now: a journey, another test, a release check, or nothing. "Nothing" is the owner's decision, so list each such guard by name.

Match by behavior: open the test that is said to cover the guard and find the assertion that would fail without it.
