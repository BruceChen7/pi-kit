# memory

Cross-session memory extension for pi: proposition-level graph memory with lexical + graph + local multilingual-e5-small semantic recall, write governance, correction ledger and maintenance tools.

## Storage

- SQLite database: `~/.pi/agent/memory/memory.db` (`PI_MEMORY_DIR` overrides the directory).
- Embedding model: `~/.pi/agent/memory/models/Xenova/multilingual-e5-small/` (`PI_MEMORY_MODEL_DIR` overrides the model root).
  Required files:
  - `config.json`
  - `tokenizer.json`
  - `tokenizer_config.json`
  - `special_tokens_map.json`
  - `onnx/model_quantized.onnx`
- Download (about 135 MB):

  ```bash
  BASE=https://huggingface.co/Xenova/multilingual-e5-small/resolve/main
  DEST=~/.pi/agent/memory/models/Xenova/multilingual-e5-small
  mkdir -p "$DEST/onnx"
  for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json onnx/model_quantized.onnx; do
    curl -L --fail -o "$DEST/$f" "$BASE/$f"
  done
  ```
- The memory engine runs in the pi-clients shared sidecar: Zig daemon `server/embed/` (`embed`) + Go `memory-worker` (owns `memory.db`; schema/validation/base_hash/ranking/doctor), plus a lazy Rust `embed-worker` for `Xenova/multilingual-e5-small`. pi CLI and pi-clients worker talk to that Unix socket directly (no per-session proxy process); no other process opens `memory.db`. Build/deploy it from the pi-clients checkout (`make server-embed-build` / `make server-deploy`); `PI_EMBED_SERVER_BIN` / `PI_MEMORY_WORKER_BIN` override binary discovery.
- Runtime info is kept under `PI_MEMORY_RUN_DIR` (`embed-server-<hash>.json` / `.sock`, mode 0600); first client spawns the daemon and later clients connect to the same server. Sidecar exits after the idle interval (`PI_MEMORY_EMBED_SERVER_IDLE_MINUTES`, default 30; `0` disables). If the daemon was restarted or idle-exited, the client re-discovers/re-spawns it on the next call.
- Model files and the `embed-worker` binary are optional for memory CRUD/recall: when the lazy embed worker binary or model is unavailable, `/embed` returns 503, semantic signals are skipped, and recall falls back to lexical + graph; memory tools still work over RPC. Query embeddings use a 200 ms timeout inside the memory worker; document embeddings backfill asynchronously after writes and at `session_start`.
- The sidecar is required for memory tools/commands now (`unavailable` errors surface as tool errors when it cannot start); install it via pi-clients `make server-deploy` or set `PI_EMBED_SERVER_BIN`.

## Tools

- `memory_query`
- `memory_upsert`
- `memory_section`
- `memory_touch`
- `memory_hot`
- `memory_doctor`
- `memory_arbitrate`
- `memory_timeline`

## Command

`/memory [list | show <id> | edit <id> <claim> | delete <id> | doctor [days] | embed | help]`

## Environment

- `PI_MEMORY_DIR` — memory directory (default `~/.pi/agent/memory`)
- `PI_MEMORY_MODEL_DIR` — embedding model root (default `<memory dir>/models`)
- `PI_MEMORY_RUN_DIR` — sidecar runtime directory (default `<memory dir>/run`)
- `PI_MEMORY_EMBED_SERVER_START_TIMEOUT_MS` — sidecar startup wait (default 20000)
- `PI_MEMORY_EMBED_SERVER_IDLE_MINUTES` — sidecar idle shutdown minutes (default 30; `0` disables)
- `PI_MEMORY_DISABLED=1` — disable the extension
- `PI_EMBED_SERVER_BIN` — Zig embed daemon binary override
- `PI_EMBED_WORKER_BIN` — Rust embed worker binary override
- `PI_MEMORY_WORKER_BIN` — Go memory worker binary override (defaults to sibling of `embed`)
- `PI_MEMORY_CHECKUP_HOURS` — automatic checkup interval in hours (default 24; `0`/`off` disables)
- `PI_MEMORY_AUTO_ARBITRATE=0` — disable automatic arbitration of clearly dominated conflict candidates
- `PI_MEMORY_PROVISIONAL_AGED_DAYS` — provisional claim age warning threshold in days (default 7)
- `PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS` — auto-archive expired provisional claims older than this many days (default 30; `0`/`off` disables)
- `PI_MEMORY_PROVISIONAL_AUTO_ARCHIVE=0` — disable automatic provisional archiving

## Provisional lifecycle

`provisional=2` claims are tracked by age (`updated_at`) and use count. Automatic checkups archive aged provisional claims older than the archive threshold unless they were used enough to escalate (`useCount >= 2`); escalated provisional claims stay active and are surfaced as a stronger reminder. Doctor reports an oldest-first aged batch (up to 5) plus escalated claims, and checkup summaries include the oldest pending age and the next finalize batch. Finalize a provisional claim with `memory_upsert(id, base_hash, provisional=0)`.

## Semantic fusion

e5-small cosine is calibrated with `floor 0.74` / `ceil 0.90`; the calibrated confidence enters RRF as a fourth retrieval ranking alongside lexical IDF, two-hop graph diffusion and usage. Low-confidence semantic hits are excluded from automatic recall and remain available through `memory_query`.
