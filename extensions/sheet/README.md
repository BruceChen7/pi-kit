# sheet Extension

Pi-kit extension for [Sheet](https://github.com/DeepanshuMishraa/sheet): registers Sheet's MCP server and receives review comments that are assigned to Pi.

Sheet treats Pi as a first-class agent in Settings → Agents, presence and comments, but it has no push channel to running agents: **Send to agent → Pi** and `@pi` only change a thread's status to `Assigned { agent: "pi" }`. An agent has to pull the work with `waitForComments` / `listComments` and claim it. This extension records which Pi session authored each design and wakes that session with the design and comment IDs.

## What it does

- Registers the `sheet` MCP server with `codemode` exposure when `~/.pi/agent/mcp.json` does not already define one. A `sheet` entry in `mcp.json` takes precedence.
- Records the authoring Pi session for each design in `~/.pi/agent/sheet-owners/` when it creates or edits the design, and backfills prior designs from its own session transcript on `session_start`.
- Polls `listDesigns` + `listComments` for designs owned by the current Pi session and picks threads that a Pi session can claim: `assigned` to `pi`/`any`, or a `working` lease that expired and is claimable by `pi`. Comments assigned to other agents, open unassigned threads, live leases and resolved threads are ignored.
- For designs with no recorded owner (for example created in the Sheet UI), elects one fallback dispatcher per normalized Sheet MCP URL with a lease file in `~/.pi/agent/`. Other Pi sessions stay on `standby` without polling those designs, and take over at their next poll after the leader exits or its lease expires.
- Dedupes by `commentId + last message id`, so a later reply on an already-notified thread wakes the session again.
- Includes every claimable member of a `batchId` in the `claimComment` `commentIds` (Sheet rejects partial batch claims).
- Wakes the session with `pi.sendUserMessage()` (as a `followUp` when a turn is already running). The prompt tells the model to claim first, then load the `sheet-design-guide` skill and follow its review-comments workflow.
- Uses sessionless read-only MCP calls. Sheet answers them as an anonymous client, which avoids showing a second "Pi" presence badge in every polled design and avoids "Also working in this design" notes on other agents' tool results.

The extension does **not** claim comments itself: `claimComment` and direct-fix `resolveComment` must come from the model's own MCP session, and claims expire after 30 seconds.

## Configuration

`~/.pi/agent/sheet.json` is optional:

```json
{
  "url": "http://127.0.0.1:4100/mcp",
  "inbox": true,
  "pollMs": 3000
}
```

`inbox` defaults to `true`; set it to `false` or use `/sheet inbox off` to stop polling. `pollMs` must be at least 500.

Environment overrides for one-off runs: `SHEET_MCP_URL`, `SHEET_INBOX` (`on`/`off`), `SHEET_INBOX_POLL_MS`, `SHEET_CONFIG_PATH`. Sheet Dev uses `http://127.0.0.1:4101/mcp`.

## Commands

| Command                | What it does                                                                      |
| ---------------------- | --------------------------------------------------------------------------------- |
| `/sheet status`        | Show the MCP url, whether the inbox is on, and the design count or offline error. |
| `/sheet inbox on\|off` | Start or stop polling and persist the setting in `sheet.json`.                    |

`/sheet status` shows the inbox state: the design count for the designs this session is handling, or `offline` when Sheet is unreachable, and `standby` when another Pi session is receiving or no design is owned by this session. Polling backs off up to 60 seconds while offline.

## Requirements

- Sheet 1.0.2 or newer, running on the same machine (loopback only). Start `sheet-mcp` with the same data directory if the desktop window is closed.
- The `sheet-design-guide` skill in `~/.agents/skills/` (Sheet → Settings → Agents → Install skill).

## Limits

- A design's recorded authoring session receives its assignments; other Pi sessions skip that design. If the owner session is not running, its assignments wait until that session is resumed or reopened.
- Designs without a recorded owner use the fallback dispatcher lease. If the leader exits or stops renewing before claiming, a standby session re-delivers the assignment once it takes over. The lease is local to the machine, stored in `~/.pi/agent/`, and keyed by the normalized Sheet MCP URL.
- A reply on a thread already claimed by this session (live `working` lease) is not re-delivered until the lease expires; the model sees it if it re-reads the thread.
- Sharing one Sheet instance across machines is not supported by Sheet's loopback server.
