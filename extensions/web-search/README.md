# pi-web-search

Pi extension that registers a `web_search` tool. The default `auto` provider does
**not** require Codex: it searches with OpenCLI, extracts page content with
Defuddle or `opencli web read`, and summarizes with DeepSeek. The legacy Codex
CLI pipeline remains available via `provider=codex`.

This copy is vendored into `pi-kit` under `extensions/web-search` and is
registered by default from the root `package.json`.

## How it works

Default provider: `auto`.
1. **Direct URL query** — if the query is just a URL (including
   `https://defuddle.md/<url>` mirrors), extract it directly with Defuddle.
   When Defuddle is disabled or fails, try `opencli web read --stdout`.
2. **OpenCLI search** — run search adapters in order until one returns results:
   - Google (`opencli google search`)
   - DuckDuckGo (`opencli duckduckgo search`)
   - Brave (`opencli brave search`)
3. **Page extraction** — for the top candidates, try Defuddle first, then
   `opencli web read --stdout`; if both fail, keep the search snippet and
   continue with the rest of the sources.
4. **DeepSeek summary** — send the query plus numbered source snippets/page
   excerpts to DeepSeek, asking for an answer that cites sources inline as
   `[1]`, `[2]`, etc.
5. **Fallback** — when every OpenCLI search adapter fails, `auto` runs built-in
   DeepSeek server-side search (`web_search_20260209` over the Anthropic-compatible
   endpoint) using the same DeepSeek API key. If that also fails, the tool
   returns a clear failure result.

Providers:
- `auto` — OpenCLI + DeepSeek summary, with built-in DeepSeek server-side search fallback
- `opencli` — OpenCLI + DeepSeek summary only
- `deepseek` — built-in DeepSeek server-side search only
- `codex` — legacy Codex CLI pipeline

## Requirements

### Default path (`auto` / `opencli`)

- Node.js 22+
- OpenCLI installed and on `PATH` (override with `PI_OPENCLI_PATH`), with its
  browser bridge working:
  - Chrome (or a compatible browser) running with the OpenCLI Chrome extension
    connected
  - OpenCLI daemon running
  - verify with `opencli doctor` and `opencli list`
- DeepSeek API key, resolved from either:
  - Pi model registry (`ctx.modelRegistry.getApiKeyForProvider("deepseek")`,
    e.g. after `/login` with DeepSeek), or
  - `ANTHROPIC_AUTH_TOKEN`, or
  - `DEEPSEEK_API_KEY`

### Legacy path (`provider=codex`)

- authenticated Codex CLI session
- Codex CLI available in `PATH`, in a common npm location, or pointed to with
  `PI_CODEX_WEB_SEARCH_CODEX_PATH`
- check with `codex login status`

## Mode, freshness, and timeout mapping

| Setting                       | Fast                                 | Deep                                  |
| ----------------------------- | ------------------------------------ | ------------------------------------- |
| OpenCLI search adapters       | Google → DuckDuckGo → Brave          | Google → DuckDuckGo → Brave           |
| Results requested per adapter | 5                                    | 8                                     |
| Pages extracted for context   | up to 2                              | up to 4                               |
| Page excerpt budget           | 6,000 chars/page, 12,000 chars total | 10,000 chars/page, 30,000 chars total |
| DeepSeek summary tokens       | 1,200                                | 2,000                                 |

Freshness:
- `cached` — no recency filter; normal ranking
- `live` — passes `--time w` (last week) when the DuckDuckGo adapter is used.
  Google and Brave adapters expose no time-filter flag in OpenCLI, so their
  recency relies on normal ranking; auto-promotes fast queries containing
  recency cues (`today`, `latest`, `current`, `now`, `weather`, `price`,
  `breaking`, `urgent`) to `live`.

Timeouts and failure behavior:
- each OpenCLI search adapter: 30 seconds
- `opencli web read`: 30 seconds per page; Defuddle uses `defuddle-timeout-ms`
  (default 45 seconds)
- DeepSeek summary request: 60 seconds
- OpenCLI adapter failure/empty result falls through to the next adapter
- Defuddle failure for a page falls back to `opencli web read`, then to the
  search snippet
- all-adapter failure under `auto` falls back to built-in DeepSeek server-side search
- cancellation propagates; otherwise failures return a structured failure
  result instead of crashing the tool
- oversized output is truncated and saved to a temp file

The legacy `provider=codex` path still uses the fast/deep timeout and query
budget settings, plus Codex-specific retry/model fallback behavior.

## Install

Inside `pi-kit`, no separate install step is required. The root `package.json`
registers this extension by default:

```json
{
  "pi": {
    "extensions": ["./extensions/web-search"]
  }
}
```

Reload Pi after changing the extension:

```text
/reload
```

## Tool

### `web_search`

Parameters (unchanged):
- `query: string` — what to search for
- `maxSources?: number` — optional cap from 1 to 10. If omitted, the saved fast/deep default is used for the chosen mode.
- `mode?: "fast" | "deep"` — optional depth override. If omitted, the saved default mode is used.
- `freshness?: "cached" | "live"` — optional freshness override. Use `live` for time-sensitive questions.

Behavior:
- default provider `auto` does not invoke `codex`
- requires a non-empty query
- defaults: provider `auto`, mode `fast`, fast freshness `cached`, deep freshness `live`, max sources `5`
- supports explicit `cached`/`live` freshness and `fast`/`deep` depth overrides
- extracts URL-only queries with Defuddle, or `opencli web read` if Defuddle is off/fails
- shows OpenCLI adapter attempts, query count, page reads, fallback, and failure
  reasons in Pi's tool UI and expanded details (`Ctrl+O`)
- returns a concise summary plus numbered sources with URLs and snippets
- returns a structured soft failure when search or summarization cannot finish

## Settings

Use the slash command below to persist defaults across sessions:

```text
/web-search-settings
```

Interactive groups:
- Search provider
- Search defaults
- Codex runtime (legacy `provider=codex`)
- Defuddle behavior
- Timeouts
- Query budgets

Direct subcommands:

```text
/web-search-settings status
/web-search-settings provider auto
/web-search-settings provider opencli
/web-search-settings provider deepseek
/web-search-settings provider codex
/web-search-settings default-mode deep
/web-search-settings fast-freshness cached
/web-search-settings deep-freshness live
/web-search-settings fast-max-sources 5
/web-search-settings deep-max-sources 5
/web-search-settings default-max-sources 5
/web-search-settings codex-model llm-gateway--gpt-5.5
/web-search-settings codex-model inherit
/web-search-settings defuddle-mode direct
/web-search-settings fast-timeout-ms 90000
/web-search-settings deep-timeout-ms 240000
/web-search-settings defuddle-timeout-ms 45000
/web-search-settings fast-query-budget 10
/web-search-settings deep-query-budget 24
/web-search-settings reset
```

Notes:
- `default-max-sources` remains a compatibility alias updating both fast and deep caps.
- `codex-model` only applies to `provider=codex`.
- Settings file: `~/.pi/agent/pi-web-search.settings.json`; existing
  files without `provider` normalize to `auto`.
- Timeout/query-budget settings apply to the Codex backend; OpenCLI and DeepSeek
  stages use the fixed per-stage limits documented above.

## Example

```json
{
  "query": "latest Node.js LTS release",
  "maxSources": 3
}
```

## Troubleshooting

### OpenCLI searches fail immediately

Check the browser bridge and adapters:

```bash
opencli doctor
opencli list
opencli duckduckgo search "node lts" --limit 3 --format json
```

Google may present a CAPTCHA; the pipeline automatically tries DuckDuckGo and
Brave. Keep Chrome running with the OpenCLI extension connected.

### DeepSeek summary fails

The summary stage and server-side search fallback both need a DeepSeek key. Check:

```bash
pi /login   # select DeepSeek, or set DEEPSEEK_API_KEY
```

### Legacy Codex provider reports no sources

Codex accepts `-c web_search="cached"` even when the active model cannot use the
hosted search tool. Pin a working model with
`/web-search-settings codex-model <model>`, or stay on the default `auto`
provider which does not use Codex.

## Notes

- This extension does **not** register the native OpenAI Responses `web_search`
  tool directly inside Pi.
- The default path delegates search to OpenCLI, page extraction to
  Defuddle/`opencli web read`, and summarization to DeepSeek.

## License

MIT
