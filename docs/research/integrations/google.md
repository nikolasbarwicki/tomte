# Google group: Gmail, Calendar, Drive, Docs, Sheets

Checked on 2026-12-29 against Google's guides and an unauthenticated `tools/list` answer from each server. No fact here comes from a call with a signed-in Google account. **[V]** marks a fact read in a source, **[I]** an inference.

All five services run on Google's hosted MCP servers. The host is the MCP client and gives the Claude CLI an in-process server for each (`packages/host/src/integrations/google/`, [ADR 0016](../../adr/0016-google-services-run-through-googles-mcp-servers.md)). The earlier sign-in research is in [google-oauth-research.md](../google-oauth-research.md).

## Shared facts [V]

- Google hosts one remote MCP server per product. The servers for Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks and People are **generally available**. Only Classroom and Universal Search still need the Workspace Developer Preview Program. Source: https://developers.google.com/workspace/guides/configure-mcp-servers
- Transport: **Streamable HTTP**. URLs:
  - Gmail `https://gmailmcp.googleapis.com/mcp/v1`
  - Calendar `https://calendarmcp.googleapis.com/mcp/v1`
  - Drive `https://drivemcp.googleapis.com/mcp/v1`
  - Docs `https://docsmcp.googleapis.com/mcp/v1`
  - Sheets `https://sheetsmcp.googleapis.com/mcp/v1`
- **No dynamic client registration.** `https://<host>/.well-known/oauth-protected-resource/mcp/v1` names `https://accounts.google.com/` as the authorization server and `header` as the only bearer method. Google's OpenID configuration has no `registration_endpoint`. The catalog entries therefore use `{ kind: "oauth", client: "own" }`.
- **The client must be marked for an agent.** The servers reject a user's OAuth client that does not have **Use this client for an AI-powered agent** selected.
- **`tools/list` needs no sign-in.** Google checks the token and its scopes on `tools/call`, so a successful `tools/list` does not prove that the sign-in works.
- **Refresh tokens.** A Web application client gets one only when it asks for offline access, with `access_type=offline` or the `offline_access` scope next to an API scope. `prompt=consent` makes Google issue a new one for an app the user already authorized. Tomte's Google sign-in (`integrations/google-oauth.ts`) sends both parameters.

## Setup

**Personal mode** is Google's setup for one person's own account [V]. One console page creates the project and the client, and enables the core Workspace APIs and MCP services. The `setupUrl` of the Google catalog entries opens it with **Web application** and the agent setting selected.

- It needs no app verification and no separate consent screen setup.
- It has no user cap, no 7-day token expiry and no unverified-app screen.
- Only the Google Account that created the client can sign in. Another account gets `client_user_mismatch`.
- The choice is permanent. An External or Internal project cannot change to Personal, and a Personal project cannot change to External or Internal. An owner with an older External project needs a new project.
- An account in a Workspace organization may still need its administrator to allow restricted scopes.

**Internal** limits sign-in to members of the project's Google Cloud organization [V]. The Personal mode page does not create it. The owner follows the guide's manual setup: enable each API and MCP service, configure the consent screen, add the scopes, and create a Web application client with the agent setting.

**External** in Testing status still expires a test user's grant after seven days [V].

**One client serves every Google server** [V]: the guide's example configuration uses the same client ID and secret for all of them. Each server is a separate connection with its own token [I]. The Google catalog entries share one `appLabel`, so Tomte reuses the client the owner entered for one of them.

## Approvals through elicitation [V]

The servers ask the user to approve some calls through MCP form elicitation, protocol version 2026-07-28. Source: https://developers.google.com/workspace/guides/mcp-elicitation

- Instead of running the tool, the server returns `resultType: "input_required"` with a Markdown message, the allowed choices and an opaque `requestState`. The client repeats the same call with the user's choice and the `requestState`.
- For a personal account, reads run without approval, and so do most writes that affect only the user. Sending, sharing and changing shared items ask. Moving an item to the trash always asks.
- A Workspace administrator can set other rules, or block a call.
- A call that needs approval fails with `MissingRequiredClientCapability` when the client does not declare elicitation support.
- `/mcp/v1self` is a second endpoint for clients without elicitation. It leaves out some tools, for example `delete_event` on Calendar and `share_file` on Drive.

The host declares elicitation support and shows Google's request as a card with **Allow once** and **Don't allow**, in the web UI and on Telegram. It does not offer Google's "Always allow" choices. A request in any other form than the one Google documents is refused, and nothing is run.

## Scope classification

The Drive classes come from https://developers.google.com/workspace/drive/api/guides/api-specific-auth [V]. The classes of the other scopes are [UNVERIFIED].

- `drive.file`: non-sensitive. It covers files that the app created or that the user opened with it.
- `drive.readonly`, `drive`: **restricted**.
- `documents(.readonly)`, `spreadsheets(.readonly)`, `calendar.*`: sensitive.

Without `drive.readonly`, search by name will probably fail on files the app did not open [I].

## Services

The tables list every tool in the server's `tools/list` answer. A bot sees only those that are also in the service's table in `packages/host/src/integrations/google/services.ts`, without the arguments that attach files. "Destructive" is the server's `destructiveHint`. Every read tool has `readOnlyHint: true`.

### `google-calendar`: Google Calendar

- Scopes in the catalog: `calendar.calendarlist.readonly calendar.events.freebusy calendar.events`. The guide also lists `calendar.events.readonly`, which `calendar.events` covers for `list_events`.

| Kind               | Tools                                                                         |
| ------------------ | ----------------------------------------------------------------------------- |
| Read               | `list_events`, `get_event`, `list_calendars`, `suggest_time`, `search_events` |
| Write              | `create_event`, `update_event`, `respond_to_event`                            |
| Write, destructive | `delete_event`                                                                |

`create_event`, `update_event` and `respond_to_event` can notify other people, although the server marks them `openWorldHint: false`.

### `google-drive`: Google Drive

- Scopes in the catalog: `drive.readonly drive.file`, the same as the guide.

| Kind               | Tools                                                                                                                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read               | `search_files`, `list_recent_files`, `get_file_metadata`, `get_file_permissions`, `read_file_content`, `download_file_content`, `list_file_revisions`, `list_shared_drives`, `get_shared_drive_metadata` |
| Write              | `create_file`, `copy_file`, `share_file`, `request_access`, `add_comment_reply`, `resolve_comment_thread`                                                                                                |
| Write, destructive | `update_file`, `upload_file_revision`, `trash_file`                                                                                                                                                      |

`trash_file` moves a file to the trash. No tool deletes a file permanently. `share_file`, `update_file` and `trash_file` accept `drive.file` or `drive`. With the catalog's scopes they will probably work only on files that `drive.file` covers, in practice those Tomte created [I]. This is not confirmed: no write has been tried with a signed-in account.

### `google-docs`: Google Docs

- Scopes in the catalog: `drive.readonly drive.file documents`. The guide also lists `documents.readonly`.

| Kind               | Tools        |
| ------------------ | ------------ |
| Read               | `read_doc`   |
| Write, destructive | `update_doc` |

### `google-sheets`: Google Sheets

- Scopes in the catalog: `drive.readonly drive.file spreadsheets`. The guide also lists `spreadsheets.readonly`.

| Kind               | Tools                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| Read               | `get_spreadsheet`, `get_values`                                                                              |
| Write              | `update_values`, `append_values`, `update_formulas`, `insert_dimension`, `copy_sheet_to_another_spreadsheet` |
| Write, destructive | `update_spreadsheet`, `batch_clear_values`                                                                   |

`update_values` can overwrite cells, although the server does not mark it destructive.

### `gmail`: Gmail

- Scope in the catalog: `gmail.modify`. It covers reading, drafts, sending, labels and the trash.
- Tomte offers 26 of the 30 tools. It leaves out `create_filter`, `list_filters`, `apply_sensitive_thread_label` and `apply_sensitive_message_label`.

| Kind               | Tools                                                                                                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read               | `search_threads`, `get_thread`, `get_message`, `list_drafts`, `get_draft`, `list_labels`, `list_filters`                                                                                                                    |
| Write              | `create_draft`, `update_draft`, `label_thread`, `label_message`, `update_message_labels`, `create_label`, `update_label`, `create_filter`, `untrash_thread`, `untrash_message`, `unmark_thread_spam`, `unmark_message_spam` |
| Send               | `send_message`, `reply`, `forward`                                                                                                                                                                                          |
| Write, destructive | `unlabel_thread`, `unlabel_message`, `apply_sensitive_thread_label`, `apply_sensitive_message_label`, `trash_thread`, `trash_message`, `mark_thread_spam`, `mark_message_spam`                                              |

The send tools have `openWorldHint: true` and `destructiveHint: false`. In Tomte they always ask the owner.

No tool downloads an attachment. `get_message` and `get_thread` list a message's attachments, but `get_draft` does not list a draft's. `get_draft` refuses the `RAW` format for a draft with attachments, inline images or a complex body, according to its reference page. The host uses that refusal to recognize such a draft.

## Gotchas

- Workspace administrators can block third-party apps or an API. The guide's troubleshooting section points to the OAuth log events in the Admin console.
- A verified client owned by Tomte would need Google's restricted-scope review for `drive.readonly`, as for Gmail.
- The client must list the redirect address that the card shows. Google Web clients accept `http://localhost:<port>` redirects [I].

## Sources read

- https://developers.google.com/workspace/guides/configure-mcp-servers
- https://developers.google.com/workspace/guides/mcp-elicitation
- https://support.google.com/cloud/answer/15549945 (Personal, Internal, External, Testing)
- https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server, …/sheets/…, …/docs/…, …/drive/api/guides/configure-mcp-server
- https://developers.google.com/workspace/calendar/api/v3/reference/mcp, …/sheets/api/reference/mcp, …/docs/api/reference/mcp, …/drive/api/reference/mcp, …/gmail/api/reference/mcp, and the scopes on their `tools_list` pages
- https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- https://developers.google.com/identity/protocols/oauth2/scopes
- Live requests: `tools/list` on the five hosts, their protected-resource metadata, and the OpenID configuration of accounts.google.com
