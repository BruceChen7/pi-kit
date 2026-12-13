# codemode contract

codemode lets the model run a JavaScript script that calls pi's other tools, so a pi-kit tool is only reachable to scripts if the runtime still resolves it: `tools.x()` must find it, and the value the script receives must be the tool's `structuredContent` when it declares `outputSchema`, text otherwise. pi changed that surface in 1.9.0 (description shortened, `api()` added, `inlineBudget` default 0) and 1.10.0 (`reachesTools` no longer sees tools registered late), so this recipe drives a real codemode script and asserts what our tools resolve to.

## Sub-features

- `codemode-tool-surface`: `codemode` is registered, its description stays short, its exposure is `model-only`, and it is not callable through `ctx.executeTool()`.
- `structured-resolution`: a tool with `outputSchema` + `structuredContent` resolves to the object inside a script.
- `text-resolution`: a tool without `outputSchema` resolves to its text.
- `plugin-tool-reachable`: a chosen pi-kit tool runs from a script and returns a value.
- `script-discovery`: `api("<tool>")`, `ALL_TOOLS`, and the unknown-tool message all name that tool.

## How to get to it (user POV)

- The model writes a codemode script itself; a user sees the tool call and the script output.
- A pi-kit tool becomes script-reachable as soon as its extension loads and the tool is registered (`session_start` registrations such as `qmd-search` need the host to bind extensions).
- No user-facing switch: codemode is on when the session has the `codemode` tool.

## Driving it with verify-plugin

Preconditions: repository root, `npm install` done, `node` and the repo's peer pi version installed. No model, no `pi` on `PATH`, no network: the script drives `codemode.execute()` directly and calls the nested tools through the agent's pipeline.
- Prove the contract with the default sample (`poteto-route`, text-only tool):
  `node scripts/verify-codemode.mjs`
  Observable: ten `PASS` lines, ending in `PASS codemode contract` plus an `evidence:` path; `summary.json` in that directory holds the facts and per-check verdicts.
- Prove a tool that declares `outputSchema` resolves to an object (`qmd-search`, needs `qmd` on `PATH`):
  `node scripts/verify-codemode.mjs --plugin extensions/qmd-search --tool qmd_status --args '{}'`
  Observable: `PASS plugin tool runs from a script (object: …)`; the detail line starts with `object:` instead of `string:`.
- Exit codes: `0` pass, `1` fail, `2` bad arguments.

## Gotchas

- The script uses two pi internals: `session._extensionRunner.createToolContext()` and `session.state.messages` (codemode's nested calls need an assistant message that issued the parent call). When a pi upgrade breaks the script itself with a stack trace rather than a `FAIL <check>` line, suspect those first.
- No model is involved, so this proves the *tool contract*, not that a model chooses to use codemode. Prompt-level behavior (`inlineBudget` 0 meaning declarations are not inlined in the `codemode` system-prompt section) needs a real turn; if you run one, keep the transcript and say so, otherwise write `Skipped:`.
- `codemode` is registered by the `codemode` built-in extension: a loader with `noExtensions: true` must pass `createCodemodeExtension()` in `extensionFactories`, otherwise the tool is simply absent.
- Scripts are told not to start other scripts, and `codemode`'s own exposure is `model-only`, so an extension cannot wrap codemode: `getCallableToolNames()` leaves it out on purpose.
- Tool registration timing matters. Tools registered inside `session_start` (for example `qmd-search`, which also skips registration when the `qmd` binary is missing) do not exist until the host binds extensions; `--tool qmd_status` fails with "not found" instead of a real verdict when that was missed.
- `api()`, `describeTool()`, `describeNamespace()`, and `searchTools()` are async. `JSON.stringify(api("x"))` without `await` prints `{}` and looks like a missing tool.
