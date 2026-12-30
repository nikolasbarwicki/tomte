# 0020: The channels layer is removed

Status: accepted, 2026-12-30. Supersedes [ADR-0010](0010-channels-deliver-needs-you-items.md).

## Context

ADR-0010 gave Tomte a channel interface that delivered needs-you items and routine results outside the web UI and routed answers back. Telegram was its only adapter outside tests.

The owner no longer uses Telegram and does not want to maintain the layer.

## Decision

The owner decided that Tomte no longer contains Telegram, and that the whole channels layer is deleted rather than the adapter alone.

Reaching the owner away from the computer is postponed, not rejected. Once the core features are more mature, the owner plans a similar or better feature: preferably a native mobile app, otherwise Telegram, Slack or WhatsApp. A chat adapter could start from the code in git history (see [Restoring it](#restoring-it)).

Needs-you items are answered only in the web UI or the desktop app. Nothing is sent to a phone.

The owner also decided that failed runs get a needs-you item before the layer goes: a routine run that fails or is interrupted now raises a notice ([ADR-0009](0009-unattended-runs-park-on-durable-human-waits.md)).

**Migration.** Schema step V37 drops the tables `channel_links`, `channel_link_codes` and `channel_cards` and the columns `routines.notify_result` and `chat_origins.origin`. `chat_origins.set_at` stays, because it chooses the harness of a new bot. Before the step, a host that still has `channel_links` deletes the stored bot token (`channel-token:telegram`) from the secret store. If the store refuses, the host logs it and does not try again. Deleting Tomte's copy does not revoke the token: the owner revokes it with @BotFather.

The step was checked on 2026-12-30 on copies of the owner's own data, with a separate secret store, routines paused and stand-in agent CLIs. Apart from the dropped tables and columns, every row was kept, a made-up token was deleted and another secret was not, and the previous code refused the migrated database without changing it.

## Consequences

What the owner stops hearing:

| Event                                             | Before, with Telegram linked      | Now                                                                   |
| ------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------- |
| Approval, question, takeover, external event      | Card on the phone, answered there | Needs-you bar, sidebar count, desktop banner                          |
| Single failed or interrupted routine run          | Message                           | Needs-you notice                                                      |
| Five failures in a row, absence pause             | Card                              | Needs-you notice                                                      |
| Park expired after 24 hours                       | Message                           | Needs-you notice; a standard bot's chat also gets its line, as before |
| Successful run with "Send the result to my phone" | Message                           | Run history only                                                      |
| Harness signed out, update failed                 | Message                           | Banner in the web UI and desktop app                                  |

- A bot can no longer be written to from a phone through `@Name` or a reply.
- A phone message or button also counted as presence. With `TOMTE_PAUSE_AFTER_ABSENCE_DAYS` above 0 (the default is 0, off), an owner who only used Telegram has routines paused unless they open the web UI.
- The guards on the channel itself are gone with it: only the linked account could act, and link codes were single use, expired, rate limited and stored as digests.
- **Rolling back.** The previous version cannot open a V37 database. On a server, going back needs **Restore \<version> and its database**, which loses everything changed since. The token is not restored with it and has to be pasted again. The same holds when the update helper goes back on its own after a failed health check: the database comes back, the token does not.

## Restoring it

The code is in git history. Commit `4d1e6a5` is the last one before the removal began and holds the whole layer: `packages/host/src/channels`, the Channels page in `packages/web/features/channels`, their tests and the smoke. Later commits removed it in parts, so the parent of the commit that deleted the host folder no longer has the page. A restored adapter needs a new schema step that creates the tables again; the old steps stay in `platform/db.ts` and are not run a second time.
