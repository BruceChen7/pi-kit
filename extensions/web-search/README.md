# pi-web-search

Pi extension that registers a `web_search` tool. It searches with OpenCLI,
extracts page content with Defuddle or `opencli web read`, and summarizes with
the active Pi model.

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
   `opencli web read --stdout`; if both fail, keep the search snippet.
4. **Pi summary** — ask the active Pi model to answer from the numbered source
   snippets/page excerpts with inline citations (`[1]`, `[2]`, …). If no model
   is available or summarization fails, the tool returns the OpenCLI sources and
   page excerpts without a synthesized answer.
5. **Fallback** — when every OpenCLI search adapter fails, `auto` tries built-in
   DeepSeek server-side search. If that also fails, the tool returns a structured
   failure result.

Providers:
- `auto` — OpenCLI + active Pi model summary, with DeepSeek fallback
- `opencli` — OpenCLI + active Pi model summary only
- `deepseek` — built-in DeepSeek server-side search only

## Requirements

### OpenCLI path (`auto` / `opencli`)

- Node.js 22+
- OpenCLI installed and on `PATH` (override with `PI_OPENCLI_PATH`), with its
  browser bridge working:
  - Chrome (or a compatible browser) running with the OpenCLI Chrome extension
    connected
  - OpenCLI daemon running
  - verify with `opencli doctor` and `opencli list`
- an active, authenticated Pi model for summary (any provider)

### DeepSeek fallback / `provider=deepseek`

DeepSeek API key resolved from the Pi model registry
(`getApiKeyForProvider("deepseek")`), `ANTHROPIC_AUTH_TOKEN`, or
`DEEPSEEK_API_KEY`.

## Mode and freshness

| Setting             | Fast                                 | Deep                                  |
| ------------------- | ------------------------------------ | ------------------------------------- |
| Results per adapter | 5                                    | 8                                     |
| Pages extracted     | up to 2                              | up to 4                               |
| Page excerpt budget | 6,000 chars/page, 12,000 chars total | 10,000 chars/page, 30,000 chars total |
| Summary max tokens  | 1,200                                | 2,000                                 |

Freshness:
- `cached` — no recency filter; normal ranking
- `live` — passes `--time w` (last week) when the DuckDuckGo adapter is used.
  Google and Brave adapters expose no time-filter flag in OpenCLI, so their
  recency relies on normal ranking; auto-promotes fast queries containing
  recency cues (`today`, `latest`, `current`, `now`, `weather`, `price`,
  `breaking`, `urgent`) to `live`.

Failure behavior:
- OpenCLI adapter failure/empty result falls through to the next adapter
- Defuddle failure for a page falls back to `opencli web read`, then to the
  search snippet
- all-adapter failure under `auto` falls back to built-in DeepSeek server-side search
- summary failure degrades to raw OpenCLI sources/page excerpts
- cancellation propagates; otherwise failures return a structured failure
  result instead of crashing the tool
- oversized output is truncated and saved to a temp file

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

Parameters:
- `query: string` — what to search for
- `maxSources?: number` — optional cap from 1 to 10. Defaults to the saved fast/deep value.
- `mode?: "fast" | "deep"` — optional depth override
- `freshness?: "cached" | "live"` — optional freshness override

Behavior:
- default provider `auto`
- requires a non-empty query
- extracts URL-only queries with Defuddle, or `opencli web read` if Defuddle is off/fails
- returns a concise summary plus numbered sources with URLs and snippets
- returns raw sources when summarization fails; returns a structured soft
  failure when search cannot finish

## Settings

Persist defaults with:

```text
/web-search-settings
```

Direct subcommands:

```text
/web-search-settings status
/web-search-settings provider auto
/web-search-settings provider opencli
/web-search-settings provider deepseek
/web-search-settings default-mode deep
/web-search-settings fast-freshness cached
/web-search-settings deep-freshness live
/web-search-settings fast-max-sources 5
/web-search-settings deep-max-sources 5
/web-search-settings defuddle-mode on
/web-search-settings defuddle-mode off
/web-search-settings defuddle-timeout-ms 45000
/web-search-settings reset
```

Settings file: `~/.pi/agent/pi-web-search.settings.json`.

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

### Summary fails

The summary stage uses the active Pi model; pick/authenticate a model with
`/model` or `/login`. When it fails, OpenCLI search/page extraction still
returns raw sources. The server-side search fallback separately needs a valid
DeepSeek key and reports which key source it tried.

## License

MIT
