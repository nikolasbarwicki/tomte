# 0016: Google's services run through Google's hosted MCP servers, called by the host

Status: accepted. Supersedes [ADR-0012](0012-gmail-is-a-built-in-integration-on-the-rest-api.md). Relates to [ADR-0003](0003-feature-modules-and-dependency-rules.md) (the integrations module keeps its layer), [ADR-0009](0009-unattended-runs-park-on-durable-human-waits.md) (an unattended call parks on its approval) and [ADR-0010](0010-channels-deliver-needs-you-items.md) (a channel shows the wait's own actions). The spec is `.scratch/google-mcp/spec.md`; the research is [`docs/research/integrations/google.md`](../research/integrations/google.md).

## Context

ADR-0012 put Gmail on the Gmail REST API, because Google's hosted Gmail server was a preview that could not send. Both reasons are gone, and two new facts decide the matter:

- **Google's terms.** The [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) says that a tool driven by an AI agent "must use a Google MCP" to reach Workspace data. Google counts its hosted MCP servers and its command-line tool `gwscli` as such. The addendum takes effect on 1 February 2027 ([release notes](https://developers.google.com/workspace/release-notes)). The only exception is internal use that a Workspace administrator certifies.
- **Google's approvals.** The servers ask the user to approve some calls, for example a mail to another person or a move to the trash ([approvals guide](https://developers.google.com/workspace/guides/mcp-elicitation)). Such a call returns `input_required` with a message and an opaque `requestState`, and nothing runs until the client repeats the call with the user's choice. The Claude Agent SDK declines such requests unless its host program answers them, and Tomte never did. A call that Google wants approved therefore could not succeed while the Claude CLI was the client.

The hosted Gmail server is now generally available. It has 30 tools, three of which send mail.

## Options

- **Stay on the REST API.** It breaks the addendum from 1 February 2027. Google also limits the quota of agents that do so.
- **Let the Claude CLI call Google and answer its approvals through the SDK's callback.** Nobody has tested the CLI with this version of the protocol. The host would also lose the place where it compares a draft just before the send, wraps the result and keeps the token away from the bot.
- **Google's limited endpoint, `/mcp/v1self`.** It is for clients that cannot show approvals, so it leaves out the tools that always need one. For Gmail these include all three send tools.
- **`gwscli`.** Its sign-in redirects the browser to a local port of the machine it runs on, so on a server the owner would have to forward a port. Google says its commands and output may change without backward compatibility.
- **The host is the MCP client.** Google's guide recommends this shape: the client, the tokens and the approvals live outside what the model controls. The cost is a bridge that Tomte maintains.

## Decision

Gmail, Google Calendar, Drive, Docs and Sheets run on Google's hosted MCP servers, and **the host calls them, not the Claude CLI**.

1. **Transport.** `IntegrationTransport` has `{ type: "google", service }`. A session gets one in-process server per connected service, in `SessionIntegrations.googleServers`. The access token stays in the host. It is never written into the CLI's `--mcp-config` file. Tools are named `mcp__<service>__<tool>`.
2. **One client.** `integrations/google/client.ts` is the only file that imports `@modelcontextprotocol/client`. It speaks protocol 2026-07-28, sends every request to the service's own URL and follows no redirect. Other integrations stay on the older SDK.
3. **Sign-in.** The owner uses their own Google client, and one client serves all five cards. Sign-in is the authorization-code flow with PKCE against Google's endpoints. The card says Connected only after Google granted every scope and one real read showed that the sign-in works, because Google answers `tools/list` without a sign-in. Docs and Sheets have no tool that lists files, so their check reads a file id that does not exist. Any answer counts, a "not found" of the tool included, unless its HTTP status or the code of the tool's error is 401, 403, 408, 429 or 5xx. No answer does not count. A JSON-RPC error over HTTP 200 counts whatever its code, because Google accepted the token, unless the code means unauthenticated or permission denied (401, 403, 16 or 7) or the reason is a missing scope. A 403 stays a failure even where Google might mean the file by it, because a missing scope, a refused client and a service that is off are 403 too.
4. **Only listed tools.** `integrations/google/services.ts` gives each service a table of tools with a verb class: read, draft, organize, delete (deletes or overwrites) or send. Reads start on Auto, everything else on Ask. A tool that is not in the table is not shown and is refused, so a new send tool cannot arrive unlocked. Gmail leaves out the filter tools and the two `apply_sensitive_*` tools.
5. **Google's approval is a human wait.** The kind is `google_confirmation`, with the actions **Allow once** and **Don't allow**. In a chat the call waits for the answer. In a routine the run parks, and the resumed call sends the stored `requestState`. An Allow covers one call with exactly the same tool and input, for 24 hours, and an Allow of a routine run ends with that run. Google's "Always allow" choices are not offered: they apply to the whole Google client, so one bot's approval would cover every bot.

### Security rules

- **Sends are locked.** `send_message`, `reply` and `forward` always ask. Their policy is Ask or Off, never Auto. No always-allow rule, chat mode or approve-all setting skips the card, which offers Allow and Deny only. The lock comes from the verb class, so no catalog entry or custom integration can have one.
- **Two cards.** Tomte's card comes first and shows the exact input. Google's card follows when Google asks. Google's does not replace Tomte's, because Google does not ask about mail to yourself or when an administrator allows sends. A resumed call that already has Google's Allow does not show Tomte's card again.
- **A draft is compared before every call.** Tomte's card shows a draft's recipients, subject, text and HTML. The host reads the draft again just before each request to Google, the one after Google's card included, and refuses the send if anything changed. Google's `requestState` binds the arguments, and for a draft they are only its id. The card for a reply or a forward shows the message it is about, and for a forward also that message's text and HTML.
- **The call names every recipient and all the text.** A reply needs an address in `to`, and a forward one in `to`, `cc` or `bcc`. `send_message`, `reply`, `forward` and `update_draft` show and accept a fixed list of arguments, so one that Google adds later cannot reach a send unseen. For all other tools an added argument is visible to the bot. It appears on the approval card only when the tool is on Ask; a tool on Auto runs without a card. Two of Google's arguments are left out of the list, because the card cannot show what they do. `replyAll` lets Google choose the recipients, so the bot names everyone in `to` and `cc`. `includeSignature` adds text to a send, a reply or a forward. It stays on `create_draft`, because the card that sends the draft shows the text with the signature.
- **No files.** The host removes the arguments that attach files from the mail and calendar tools. Drive's `create_file` and `upload_file_revision` can still write file content into the owner's own Drive after approval. The host neither sends nor updates a draft that is more than its text. `get_draft` does not list attachments, so the host asks for the draft's `RAW` form, which Google refuses for such a draft as an invalid argument. A refusal without an error code counts as the same. Any other failure of that read is reported as it is, and nothing is sent or updated.
- **One retry, on 401 only.** A tool call that Google answers with 401 is sent once more with a new token. No other tool call is repeated. When the answer to a write is lost, the bot is told that the action may have happened.
- **Log lines** hold the service, the tool and the outcome (`ok`, `error`, `confirm` or a status code). They never hold arguments, results, Google's messages, `requestState` or tokens.
- **Untrusted text.** Results and Google's error text reach the bot inside an untrusted-content wrapper with a random marker, without characters that hide or reorder text, and cut at 100,000 characters. This wrapper and the approvals are the documented alternative that Google allows to its Model Armor service. The [threat model](../threat-model.md#11-googles-services-and-prompt-injection) says what they do not cover.

**Cutover.** Schema step V33 moves a Gmail row to the new transport in state needs-auth. The owner signs in once more. Their Google client and tool policies stay, and a tool that was Off also switches off the new tools that do the same. Ask or Off on `get_thread` carries to `get_message`, `get_draft` and `list_drafts`, and on `list_drafts` to `get_draft`; the stricter wins. Open approvals for Gmail tools are cancelled. The REST client is deleted, with no fallback. The other four services keep their sign-ins, states, tool policies and rules: V31 moves the Calendar row, and V34 the Drive, Docs and Sheets rows.

## Consequences

- **Attachments cannot be downloaded.** Google's server has no tool for it. A bot sees the names of a message's attachments and can give the owner the message's Gmail address.
- **Bots cannot attach files.** The owner sends a draft with attachments from Gmail. The bot gets the draft's address to pass on. A forward still carries the original message's attachments, and the card lists their names.
- **A send to another person usually takes two approvals.** An unattended run then parks twice.
- **More requests.** In a chat, sending a draft with both cards takes eight calls to Google. Two read the draft for the first card. Each of the two send requests has two reads before it. Google's free tier allows 5,000 requests a day per project and product.
- **Google can change its tools.** A renamed tool disappears from the bot until the table names it.
- **A small gap remains.** A draft edited between the last comparison and the send, a moment later, goes out as edited.
- **Data retention is not settled.** Clause 2 of the addendum limits what may be stored and forbids keeping user data after a disconnect. Tomte keeps tool results in chat history and approved inputs in the database, and Disconnect deletes only the tokens ([privacy](../privacy.md#data-from-google)). This decision does not change that.

## Evaluation

Every automated test uses the loopback fake in `testing/fake-google.ts` and `testing/fake-google-mcp.ts`. On 2026-12-29 the live servers answered `tools/list`, which needs no sign-in. On the same day the owner connected Gmail and Calendar with a real account: `list_labels`, `search_threads` and `list_calendars` answered, and one `send_message` ran after Tomte's approval, without a request from Google. Google's own approval has not been seen live, and Drive, Docs and Sheets have not been connected. These checks are pending (owner):

- A Personal mode client gets a refresh token, and the token still works after eight days.
- A send to a second address asks for Google's approval and arrives once after Allow once. Sending with a known recipient shows when Google skips its request.
- `get_draft` refuses `RAW` for a draft with an attachment and answers it for one without. If it does not, sends by draft id must go.
- `read_doc` and `get_spreadsheet` with an id that does not exist answer with something other than 401, 403, 408, 429, a 5xx or a JSON-RPC error that refuses the caller. If they do not, Docs and Sheets cannot connect, and their check must change.
- Drive's `trash_file`, `share_file` and `update_file` with the scopes Tomte asks for, `drive.readonly` and `drive.file`. They probably work only on files that Tomte created.

## When to look again

- Google offers a tool to download attachments, or lists a draft's attachments.
- The Claude CLI handles these approvals and gives the host a check just before the call. The bridge could then shrink.
- Google withdraws a server, changes the approval protocol or the free quota, or answers how the addendum applies to a personal account.
- Two cards for each send prove to be too many. Removing Tomte's card would let mail go out unasked wherever Google does not ask.
