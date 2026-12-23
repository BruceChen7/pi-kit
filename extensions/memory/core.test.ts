import { describe, expect, it } from "vitest";
import {
  buildHandoffNote,
  computeBaseHash,
  cosineSimilarity,
  embeddingTextForNode,
  embeddingTextForQuery,
  findConflictPairs,
  findSemanticNeighbors,
  findSemanticPairs,
  formatMemoryMessage,
  formatMemorySection,
  isAutoArbitrateEnabled,
  isMemoryDisabled,
  isProvisionalAutoArchiveEnabled,
  MAX_CLAIM_LENGTH,
  MAX_HANDOFF_CHARS,
  type MemoryNode,
  normalizeVector,
  parseHookTrigger,
  parseMainWorktree,
  pickConflictWinner,
  rankMemories,
  redlineMatches,
  resolveCheckupHours,
  resolveEmbedderModelRoot,
  resolveEmbedTimeoutMs,
  resolveMemoryDir,
  resolveProvisionalAgedDays,
  resolveProvisionalArchiveDays,
  semanticConfidence,
  semanticScores,
  tokenize,
  validateBody,
  validateClaim,
  validateKeywords,
} from "./core.ts";

function node(overrides: Partial<MemoryNode> = {}): MemoryNode {
  return {
    id: 1,
    claim: "Use SQLite for the memory store.",
    body: "",
    keywords: "sqlite memory storage",
    anchors: "",
    status: "active",
    provisional: 0,
    baseHash: "hash",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null,
    useCount: 0,
    pinned: false,
    pinReason: "",
    redline: null,
    correctionCount: 0,
    hookOptOut: false,
    ...overrides,
  };
}

describe("claim validation", () => {
  it("normalizes whitespace and accepts a declarative claim", () => {
    expect(validateClaim("  SQLite   stores  claims. ")).toEqual({
      ok: true,
      value: "SQLite stores claims.",
    });
  });

  it("rejects empty claims", () => {
    expect(validateClaim("   ")).toEqual({
      ok: false,
      message: "claim must not be empty",
    });
  });

  it("rejects questions", () => {
    expect(validateClaim("Does SQLite store claims?")).toEqual({
      ok: false,
      message: "claim must be a declarative proposition, not a question",
    });
    expect(validateClaim("是吗？").ok).toBe(false);
  });

  it("rejects claims over the hard length limit", () => {
    const long = "a".repeat(MAX_CLAIM_LENGTH + 1);
    const result = validateClaim(long);
    expect(result.ok).toBe(false);
  });
});

describe("keyword validation", () => {
  it("splits strings, lowercases and dedupes", () => {
    expect(validateKeywords("SQLite, Memory，图记忆 sqlite")).toEqual({
      ok: true,
      value: "sqlite memory 图记忆",
    });
  });

  it("accepts arrays and requires at least one term", () => {
    expect(validateKeywords(["Storage", "storage"])).toEqual({
      ok: true,
      value: "storage",
    });
    expect(validateKeywords(["SQLite memory", "sqlite"])).toEqual({
      ok: true,
      value: "sqlite memory",
    });
    expect(validateKeywords("")).toEqual({
      ok: false,
      message: "keywords must contain at least one term",
    });
  });
});

describe("base hash", () => {
  it("is stable across whitespace differences in the claim", () => {
    const a = computeBaseHash({
      claim: "Use  SQLite.",
      keywords: "sqlite",
      body: "",
      anchors: "",
    });
    const b = computeBaseHash({
      claim: "Use SQLite.",
      keywords: "sqlite",
      body: "",
      anchors: "",
    });
    expect(a).toBe(b);
  });

  it("changes when any content field changes", () => {
    const base = {
      claim: "Use SQLite.",
      keywords: "sqlite",
      body: "",
      anchors: "",
    };
    const hash = computeBaseHash(base);
    expect(computeBaseHash({ ...base, keywords: "memory" })).not.toBe(hash);
    expect(computeBaseHash({ ...base, body: "details" })).not.toBe(hash);
    expect(computeBaseHash({ ...base, anchors: "src/db.ts:1" })).not.toBe(hash);
  });
});

describe("lexical recall", () => {
  it("tokenizes Chinese into bigrams and stems English words", () => {
    const tokens = tokenize("图记忆 stores working");
    expect(tokens.has("图记")).toBe(true);
    expect(tokens.has("记忆")).toBe(true);
    expect(tokens.has("store")).toBe(true);
    expect(tokens.has("work")).toBe(true);
    const unicode = tokenize("Привет café");
    expect(unicode.has("привет")).toBe(true);
    expect(unicode.has("café")).toBe(true);
  });

  it("ranks keyword matches above claim matches and skips unrelated nodes", () => {
    const nodes = [
      node({
        id: 1,
        claim: "Use SQLite for persistence.",
        keywords: "sqlite memory storage",
      }),
      node({
        id: 2,
        claim: "The memory store keeps claims.",
        keywords: "memory",
      }),
      node({ id: 3, claim: "The sky is blue.", keywords: "weather" }),
    ];
    const hits = rankMemories(
      nodes,
      [],
      "where does the sqlite memory store live?",
      5,
    );
    expect(hits.map((hit) => hit.id)).toEqual([1, 2]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it("boosts pinned nodes and downweights superseded ones", () => {
    const nodes = [
      node({
        id: 1,
        claim: "Cache is invalidated on write.",
        keywords: "cache",
      }),
      node({
        id: 2,
        claim: "Cache is invalidated on write.",
        keywords: "cache",
        status: "superseded",
      }),
      node({
        id: 3,
        claim: "Cache is invalidated on write.",
        keywords: "cache",
        pinned: true,
      }),
    ];
    const hits = rankMemories(nodes, [], "cache invalidation", 5);
    expect(hits[0].id).toBe(3);
    const active = hits.find((hit) => hit.id === 1);
    const superseded = hits.find((hit) => hit.id === 2);
    expect(active?.score).toBeGreaterThan(superseded?.score ?? 0);
  });

  it("returns no hits for an unrelated query", () => {
    const hits = rankMemories([node()], [], "zebra migration", 5);
    expect(hits).toEqual([]);
  });

  it("excludes ids and low-confidence hits before applying the limit", () => {
    const nodes = [
      node({ id: 1, claim: "Alpha sqlite rule.", keywords: "alpha" }),
      node({ id: 2, claim: "Alpha memory rule.", keywords: "alpha" }),
    ];
    const excluded = rankMemories(nodes, [], "alpha", 1, {
      excludeIds: new Set([1]),
    });
    expect(excluded.map((hit) => hit.id)).toEqual([2]);
    const lowConfidence = rankMemories(
      [node({ id: 3, claim: "Alpha lonely.", keywords: "alpha" })],
      [],
      "alpha beta gamma delta epsilon zeta eta theta iota",
      1,
      { minConfidence: 0.9 },
    );
    expect(lowConfidence).toEqual([]);
  });
});

describe("three-way recall", () => {
  it("weights rarer query terms higher via IDF", () => {
    const nodes = [
      node({ id: 1, claim: "Alpha claim.", keywords: "common" }),
      node({ id: 2, claim: "Beta claim.", keywords: "rareterm" }),
      node({ id: 3, claim: "Gamma claim.", keywords: "common" }),
    ];
    const hits = rankMemories(nodes, [], "common rareterm", 5);
    expect(hits[0]?.id).toBe(2);
    expect(hits[0]?.confidence ?? 0).toBeGreaterThan(
      hits.find((hit) => hit.id === 1)?.confidence ?? 0,
    );
  });

  it("propagates two graph hops with decay and keeps unrelated nodes out", () => {
    const nodes = [
      node({
        id: 1,
        claim: "Cache invalidation uses version tokens.",
        keywords: "cache invalidation",
      }),
      node({
        id: 2,
        claim: "Deploy pipeline owns Redis restarts.",
        keywords: "deploy redis",
      }),
      node({ id: 3, claim: "Zebra migration facts.", keywords: "zebra" }),
      node({
        id: 4,
        claim: "Gamma pipeline artifact.",
        keywords: "gamma",
      }),
    ];
    const edges = [
      { src: 1, dst: 2, rel: "relates", weight: 1 },
      { src: 2, dst: 4, rel: "relates", weight: 1 },
    ];
    const hits = rankMemories(nodes, edges, "cache invalidation strategy", 10);
    expect(hits.map((hit) => hit.id)).toContain(1);
    expect(hits.map((hit) => hit.id)).toContain(2);
    expect(hits.map((hit) => hit.id)).toContain(4);
    expect(hits.map((hit) => hit.id)).not.toContain(3);
    const seed = hits.find((hit) => hit.id === 1);
    const oneHop = hits.find((hit) => hit.id === 2);
    const twoHop = hits.find((hit) => hit.id === 4);
    expect(seed?.confidence ?? 0).toBeGreaterThan(oneHop?.confidence ?? 0);
    expect(oneHop?.confidence ?? 0).toBeGreaterThan(twoHop?.confidence ?? 0);
    expect(seed?.score ?? 0).toBeGreaterThan(oneHop?.score ?? 0);
  });

  it("confirms low-confidence lexical-only hits through confidence", () => {
    const nodes = [node({ id: 1, claim: "Use SQLite.", keywords: "sqlite" })];
    const hits = rankMemories(
      nodes,
      [],
      "sqlite alpha beta gamma delta epsilon zeta eta theta",
      5,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.confidence ?? 1).toBeLessThan(0.3);
  });
});

describe("conflict detection", () => {
  it("finds near-duplicate active claims and ignores unrelated or inactive ones", () => {
    const pairs = findConflictPairs([
      node({ id: 1, claim: "The memory store lives in SQLite." }),
      node({ id: 2, claim: "The memory store lives in SQLite database." }),
      node({ id: 3, claim: "Zebra migration facts." }),
      node({
        id: 4,
        claim: "The memory store lives in SQLite.",
        status: "superseded",
      }),
    ]);
    expect(pairs).toEqual([{ a: 1, b: 2, similarity: 0.8 }]);
  });
});

describe("body validation", () => {
  it("accepts bodies within the hard limit and rejects oversized ones", () => {
    expect(validateBody(undefined)).toEqual({ ok: true, value: "" });
    expect(validateBody("short").ok).toBe(true);
    const result = validateBody("x".repeat(4001));
    expect(result.ok).toBe(false);
  });

  it("rejects too-short or punctuation-only claims", () => {
    expect(validateClaim("ok").ok).toBe(false);
    expect(validateClaim("....").ok).toBe(false);
  });
});

describe("hook trigger parsing", () => {
  it("parses tool lists with a regex pattern", () => {
    expect(parseHookTrigger("bash,edit:rm\\s+-rf")).toEqual({
      ok: true,
      value: { tools: ["bash", "edit"], pattern: "rm\\s+-rf" },
    });
    expect(parseHookTrigger("*:deploy")).toEqual({
      ok: true,
      value: { tools: ["*"], pattern: "deploy" },
    });
  });

  it("rejects missing tools, missing pattern or invalid regex", () => {
    expect(parseHookTrigger("no-colon").ok).toBe(false);
    expect(parseHookTrigger(":pattern").ok).toBe(false);
    expect(parseHookTrigger("bash:").ok).toBe(false);
    expect(parseHookTrigger("bash:[unclosed").ok).toBe(false);
    expect(parseHookTrigger("bad tool:regex").ok).toBe(false);
  });
});

describe("redline matching", () => {
  it("matches regex patterns against tool name and input", () => {
    expect(
      redlineMatches("rm\\s+-rf", "bash", { command: "rm -rf /tmp/x" }),
    ).toBe(true);
    expect(redlineMatches("rm\\s+-rf", "bash", { command: "ls" })).toBe(false);
  });

  it("falls back to substring matching for invalid regex", () => {
    expect(
      redlineMatches("[broken pattern", "bash", {
        command: "echo [broken pattern",
      }),
    ).toBe(true);
  });

  it("ignores empty patterns", () => {
    expect(redlineMatches("   ", "bash", { command: "ls" })).toBe(false);
  });
});

describe("formatting", () => {
  it("renders trigger words only into the memory section", () => {
    const text = formatMemorySection();
    expect(text).toContain("memory_hot");
    expect(text).toContain("memory_query");
    expect(text).toContain("memory_section");
    expect(text).not.toContain("Pinned memory:");
  });

  it("renders handoff and recall blocks into one message", () => {
    const text = formatMemoryMessage({
      handoff: "# Handoff\n- fix bug",
      hits: [
        {
          id: 1,
          claim: "SQLite lives in ~/.pi/agent/memory.",
          anchors: "a.ts:1",
        },
      ],
    });
    expect(text).toContain("<memory-handoff>");
    expect(text).toContain("fix bug");
    expect(text).toContain("<memory-recall>");
    expect(text).toContain(
      "#1 SQLite lives in ~/.pi/agent/memory. (verify: a.ts:1)",
    );
  });

  it("renders the checkup block", () => {
    const text = formatMemoryMessage({
      checkup: "Auto-arbitrated 1 conflict(s):\n- #1 supersedes #2",
    });
    expect(text).toContain("<memory-checkup>");
    expect(text).toContain("#1 supersedes #2");
  });

  it("returns an empty message when nothing needs injecting", () => {
    expect(formatMemoryMessage({})).toBe("");
  });
});

describe("handoff note", () => {
  it("extracts recent user requests and assistant text, skipping tool output", () => {
    const note = buildHandoffNote([
      { role: "user", content: "Implement P0 memory extension" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "1", name: "read", input: {} },
          { type: "text", text: "I added the SQLite store." },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Run the tests" }],
      },
      { role: "tool", content: "should not appear" },
    ]);
    expect(note).toContain("# Handoff");
    expect(note).toContain("Implement P0 memory extension");
    expect(note).toContain("I added the SQLite store.");
    expect(note).toContain("Run the tests");
    expect(note).not.toContain("should not appear");
  });

  it("caps long handoffs", () => {
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: "user",
      content: `message ${index} ${"x".repeat(400)}`,
    }));
    const note = buildHandoffNote(messages);
    expect([...note].length).toBeLessThanOrEqual(MAX_HANDOFF_CHARS);
  });

  it("returns empty string when no text is available", () => {
    expect(buildHandoffNote([{ role: "tool", content: "out" }])).toBe("");
  });
});

describe("semantic vectors", () => {
  it("normalizes vectors and computes cosine similarity", () => {
    const normalized = normalizeVector(Float32Array.from([3, 4]));
    expect(normalized[0]).toBeCloseTo(0.6, 5);
    expect(normalized[1]).toBeCloseTo(0.8, 5);
    expect(
      cosineSimilarity(normalized, Float32Array.from([0.6, 0.8])),
    ).toBeCloseTo(1, 5);
    expect(
      cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1])),
    ).toBe(0);
    expect(
      cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([1, 0, 0])),
    ).toBe(0);
    expect(
      cosineSimilarity(Float32Array.from([0, 0]), Float32Array.from([0, 0])),
    ).toBe(0);
  });

  it("calibrates e5 cosine to confidence with floor 0.74 and ceil 0.90", () => {
    expect(semanticConfidence(0.74)).toBe(0);
    expect(semanticConfidence(0.7)).toBe(0);
    expect(semanticConfidence(0.82)).toBeCloseTo(0.5, 5);
    expect(semanticConfidence(0.9)).toBe(1);
    expect(semanticConfidence(0.99)).toBe(1);
    expect(semanticConfidence(Number.NaN)).toBe(0);
  });

  it("builds e5 query/passage prefixes", () => {
    expect(embeddingTextForQuery(" where is it ")).toBe("query: where is it");
    expect(
      embeddingTextForNode({
        claim: "Use SQLite.",
        keywords: "sqlite memory",
        anchors: "store.ts:1",
      }),
    ).toBe("passage: Use SQLite.\nsqlite memory\nstore.ts:1");
    expect(
      embeddingTextForNode({ claim: "Use SQLite.", keywords: "", anchors: "" }),
    ).toBe("passage: Use SQLite.");
  });

  it("scores vector entries against a query vector", () => {
    const query = Float32Array.from([1, 0, 0]);
    const scores = semanticScores(query, [
      { nodeId: 1, vec: Float32Array.from([1, 0, 0]) },
      { nodeId: 2, vec: Float32Array.from([0.76, 0, 0]) },
      { nodeId: 3, vec: Float32Array.from([0.5, 0.5, 0]) },
    ]);
    expect(scores.get(1)).toBe(1);
    expect(scores.has(2)).toBe(true);
    expect(scores.has(3)).toBe(false);
  });

  it("adds a semantic retrieval list to RRF and confidence", () => {
    const nodes = [
      node({ id: 1, claim: "Alpha cache rule.", keywords: "alpha" }),
      node({ id: 2, claim: "Paraphrase without words.", keywords: "nada" }),
      node({ id: 3, claim: "Unrelated.", keywords: "other" }),
    ];
    const hits = rankMemories(nodes, [], "alpha", 5, {
      semantic: new Map([
        [2, 0.88],
        [3, 0.76],
      ]),
    });
    expect(hits.map((hit) => hit.id)).toContain(1);
    expect(hits.map((hit) => hit.id)).toContain(2);
    expect(hits.find((hit) => hit.id === 2)?.confidence).toBeCloseTo(0.875, 3);
    expect(hits.find((hit) => hit.id === 3)?.confidence).toBeCloseTo(0.125, 3);
  });
});

describe("worktree parsing", () => {
  it("returns the main worktree (first entry) from porcelain output", () => {
    const porcelain = [
      "worktree /Users/me/work/pi-kit",
      "HEAD abc",
      "branch refs/heads/master",
      "",
      "worktree /Users/me/work/pi-kit-worktrees/memory",
      "HEAD def",
      "branch refs/heads/feature",
    ].join("\n");
    expect(parseMainWorktree(porcelain)).toBe("/Users/me/work/pi-kit");
    expect(parseMainWorktree("")).toBeNull();
  });
});

describe("path and switch resolution", () => {
  it("defaults to ~/.pi/agent/memory and honors PI_MEMORY_DIR", () => {
    expect(resolveMemoryDir({}, "/home/u")).toBe("/home/u/.pi/agent/memory");
    expect(resolveMemoryDir({ PI_MEMORY_DIR: "/tmp/mem" }, "/home/u")).toBe(
      "/tmp/mem",
    );
  });

  it("treats truthy PI_MEMORY_DISABLED values as disabled", () => {
    expect(isMemoryDisabled({ PI_MEMORY_DISABLED: "1" })).toBe(true);
    expect(isMemoryDisabled({ PI_MEMORY_DISABLED: "true" })).toBe(true);
    expect(isMemoryDisabled({ PI_MEMORY_DISABLED: "0" })).toBe(false);
    expect(isMemoryDisabled({})).toBe(false);
  });
});

describe("checkup configuration and arbitration winner", () => {
  it("parses the checkup interval and auto-arbitrate switch", () => {
    expect(resolveCheckupHours({})).toBe(24);
    expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: "6" })).toBe(6);
    expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: "0" })).toBe(0);
    expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: "off" })).toBe(0);
    expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: "abc" })).toBe(24);
    expect(isAutoArbitrateEnabled({})).toBe(true);
    expect(isAutoArbitrateEnabled({ PI_MEMORY_AUTO_ARBITRATE: "0" })).toBe(
      false,
    );
    expect(isAutoArbitrateEnabled({ PI_MEMORY_AUTO_ARBITRATE: "false" })).toBe(
      false,
    );
  });

  it("only picks an auto-arbitration winner when one side clearly dominates", () => {
    const base = node({
      id: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const pinned = node({
      id: 2,
      pinned: true,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(pickConflictWinner(base, pinned)?.id).toBe(2);

    const used = node({
      id: 3,
      useCount: 4,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const fresh = node({
      id: 4,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(pickConflictWinner(used, fresh)?.id).toBe(3);

    const verified = node({
      id: 5,
      provisional: 0,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const provisional = node({
      id: 6,
      provisional: 2,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(pickConflictWinner(verified, provisional)?.id).toBe(5);

    const tie = node({ id: 7, updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(pickConflictWinner(base, tie)).toBeUndefined();
    const newerTie = node({ id: 8, updatedAt: "2026-01-05T00:00:00.000Z" });
    expect(pickConflictWinner(base, newerTie)).toBeUndefined();
  });
});

describe("semantic duplicate and conflict helpers", () => {
  it("finds semantic neighbors above the duplicate hint threshold", () => {
    const base = Float32Array.from([1, 0, 0]);
    const entries = [
      { nodeId: 1, vec: base },
      { nodeId: 2, vec: Float32Array.from([1, 0, 0]) },
      { nodeId: 3, vec: Float32Array.from([0.9, 0.43589, 0]) },
    ];
    expect(findSemanticNeighbors(base, entries, { excludeId: 1 })).toEqual([
      { nodeId: 2, cosine: 1 },
    ]);
    expect(
      findSemanticNeighbors(base, entries, { minCosine: 0.8, limit: 2 }),
    ).toHaveLength(2);
  });

  it("finds semantic conflict pairs above threshold with canonical ids", () => {
    const pairs = findSemanticPairs([
      { nodeId: 5, vec: Float32Array.from([1, 0]) },
      { nodeId: 2, vec: Float32Array.from([0.96, 0.28]) },
      { nodeId: 9, vec: Float32Array.from([0.8, 0.6]) },
    ]);
    expect(pairs).toEqual([
      { a: 2, b: 5, similarity: expect.closeTo(0.96, 2) },
    ]);
  });
});

describe("embedder configuration", () => {
  it("resolves the model root and query timeout", () => {
    expect(resolveEmbedderModelRoot({}, "/home/u")).toBe(
      "/home/u/.pi/agent/memory/models",
    );
    expect(
      resolveEmbedderModelRoot({ PI_MEMORY_MODEL_DIR: "/models" }, "/home/u"),
    ).toBe("/models");
    expect(resolveEmbedTimeoutMs({})).toBe(200);
    expect(resolveEmbedTimeoutMs({ PI_MEMORY_EMBED_TIMEOUT_MS: "50" })).toBe(
      50,
    );
    expect(resolveEmbedTimeoutMs({ PI_MEMORY_EMBED_TIMEOUT_MS: "x" })).toBe(
      200,
    );
  });
});

describe("provisional lifecycle configuration", () => {
  it("resolves aged/archive thresholds and the auto-archive switch", () => {
    expect(resolveProvisionalAgedDays({})).toBe(7);
    expect(
      resolveProvisionalAgedDays({ PI_MEMORY_PROVISIONAL_AGED_DAYS: "10" }),
    ).toBe(10);
    expect(
      resolveProvisionalAgedDays({ PI_MEMORY_PROVISIONAL_AGED_DAYS: "0" }),
    ).toBe(7);
    expect(resolveProvisionalArchiveDays({})).toBe(30);
    expect(
      resolveProvisionalArchiveDays({
        PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: "45",
      }),
    ).toBe(45);
    expect(
      resolveProvisionalArchiveDays({
        PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: "0",
      }),
    ).toBe(0);
    expect(
      resolveProvisionalArchiveDays({
        PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: "off",
      }),
    ).toBe(0);
    expect(isProvisionalAutoArchiveEnabled({})).toBe(true);
    expect(
      isProvisionalAutoArchiveEnabled({
        PI_MEMORY_PROVISIONAL_AUTO_ARCHIVE: "0",
      }),
    ).toBe(false);
    expect(
      isProvisionalAutoArchiveEnabled({
        PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: "0",
      }),
    ).toBe(false);
  });
});
