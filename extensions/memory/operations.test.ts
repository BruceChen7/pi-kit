import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  arbitrateMemory,
  deleteMemory,
  doctorMemory,
  editMemoryClaim,
  embedPendingVectors,
  evaluateToolCall,
  hotMemories,
  queryMemory,
  readSection,
  recallForPrompt,
  recordCompactionHandoff,
  runCheckup,
  semanticDuplicateHints,
  semanticScoresForQuery,
  timelineMemory,
  touchMemory,
  type UpsertParams,
  upsertMemory,
} from "./operations.ts";
import { MemoryStore } from "./store.ts";

let dir: string;
let store: MemoryStore;
const now = new Date("2026-02-01T10:00:00.000Z");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-ops-"));
  store = MemoryStore.open(path.join(dir, "memory.db"));
});

afterEach(() => {
  try {
    store.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function createClaim(overrides: Partial<UpsertParams> = {}) {
  return upsertMemory(
    store,
    {
      claim: "The memory store lives at ~/.pi/agent/memory/memory.db.",
      keywords: "memory sqlite storage",
      links: "none",
      ...overrides,
    },
    now,
  );
}

function sectionHash(id: number): string {
  return (readSection(store, id).data as { base_hash: string }).base_hash;
}

describe("memory tool operations", () => {
  it("creates, queries, reads the section, touches and lists hot memories", () => {
    const created = createClaim({
      body: "SQLite single file.",
      anchors: "src/store.ts:1",
    });
    expect(created.ok).toBe(true);
    const id = Number((created.data as { id: number }).id);

    const queried = queryMemory(store, {
      query: "where is the sqlite memory store?",
    });
    expect(queried.ok).toBe(true);
    expect(queried.text).toContain("#1");
    expect(queried.text).toContain("memory.db");
    expect(queried.text).not.toContain("SQLite single file.");

    const section = readSection(store, id);
    expect(section.ok).toBe(true);
    expect(section.text).toContain("SQLite single file.");
    expect(section.text).toContain("base_hash:");
    const baseHash = (section.data as { base_hash: string }).base_hash;
    expect(baseHash).toMatch(/^[0-9a-f]{16}$/);

    const touched = touchMemory(store, id, now);
    expect(touched.ok).toBe(true);
    expect(touched.text).toContain("use_count: 1");

    const hot = hotMemories(store, 5);
    expect(hot.ok).toBe(true);
    expect(hot.text).toContain("memory.db");
    expect(hot.text).toContain("used 1x");
  });

  it("rejects a duplicate claim and points at the existing node", () => {
    const first = createClaim();
    expect(first.ok).toBe(true);
    const duplicate = createClaim({
      claim: "  The memory store lives at   ~/.pi/agent/memory/memory.db. ",
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.text).toContain("duplicate claim");
    expect(duplicate.text).toContain("#1");
    expect((duplicate.data as { existing_id: number }).existing_id).toBe(1);
  });

  it("rejects invalid claims and missing keywords", () => {
    expect(createClaim({ claim: "Where does memory live?" }).ok).toBe(false);
    const noKeywords = upsertMemory(
      store,
      { claim: "Valid claim.", keywords: ["  "] },
      now,
    );
    expect(noKeywords.ok).toBe(false);
    expect(noKeywords.text).toContain("keywords");
  });

  it("enforces the base_hash gate on updates", () => {
    const created = createClaim();
    const id = Number((created.data as { id: number }).id);
    const section = readSection(store, id);
    const hash = (section.data as { base_hash: string }).base_hash;

    const missingHash = upsertMemory(
      store,
      { id, claim: "Changed claim." },
      now,
    );
    expect(missingHash.ok).toBe(false);
    expect(missingHash.text).toContain("base_hash is required");

    const stale = upsertMemory(
      store,
      { id, base_hash: "0000000000000000", claim: "Changed claim." },
      now,
    );
    expect(stale.ok).toBe(false);
    expect(stale.text).toContain("stale base_hash");

    const updated = upsertMemory(
      store,
      {
        id,
        base_hash: hash,
        claim:
          "The memory store lives at ~/.pi/agent/memory/memory.db in WAL mode.",
        body: "Updated details.",
      },
      now,
    );
    expect(updated.ok).toBe(true);
    const newHash = (updated.data as { base_hash: string }).base_hash;
    expect(newHash).not.toBe(hash);

    const secondUpdate = upsertMemory(
      store,
      { id, base_hash: hash, claim: "Another change." },
      now,
    );
    expect(secondUpdate.ok).toBe(false);
    expect(secondUpdate.text).toContain("stale base_hash");
  });

  it("rejects links to missing nodes and persists valid links and pinning", () => {
    const bad = createClaim({ links: [{ id: 999 }] });
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain("not found");

    const base = createClaim({ claim: "Base claim.", keywords: "base" });
    const baseId = Number((base.data as { id: number }).id);
    const linked = createClaim({
      claim: "Linked claim.",
      keywords: "linked",
      links: [{ id: baseId, rel: "refines" }],
      pinned: true,
      pin_reason: "wakeup rule",
    });
    expect(linked.ok).toBe(true);
    const id = Number((linked.data as { id: number }).id);
    const section = readSection(store, id);
    expect(section.text).toContain("refines -> #1 Base claim.");
    expect(section.text).toContain("pinned: yes (wakeup rule)");
    expect(store.listPinned().map((n) => n.id)).toEqual([id]);
  });

  it("reports missing nodes for section, touch and empty queries", () => {
    expect(readSection(store, 42).ok).toBe(false);
    expect(touchMemory(store, 42, now).ok).toBe(false);
    expect(queryMemory(store, { query: "   " }).ok).toBe(false);
    const empty = queryMemory(store, { query: "zebra" });
    expect(empty.ok).toBe(true);
    expect(empty.text).toContain("0 hits");
    expect(hotMemories(store).text).toContain("No memories stored yet.");
  });
});

describe("red line enforcement", () => {
  it("blocks matching tool calls and records violations", () => {
    const created = createClaim({
      claim: "Never run rm -rf outside /tmp.",
      keywords: "rm destructive shell",
      redline: {
        trigger: "rm\\s+-rf",
        correct_action: "Ask before deleting outside /tmp.",
        level: "block",
      },
    });
    expect(created.ok).toBe(true);

    const decision = evaluateToolCall(
      store,
      "bash",
      { command: "rm -rf /Users/me/work" },
      now,
    );
    expect(decision).toMatchObject({ action: "block", redlineId: 1 });
    expect(decision?.reason).toContain("Never run rm -rf outside /tmp.");
    expect(decision?.reason).toContain("Ask before deleting outside /tmp.");
    expect(store.listRedlines()[0]?.violations).toBe(1);

    expect(
      evaluateToolCall(store, "bash", { command: "ls -la" }, now),
    ).toBeUndefined();
    expect(
      evaluateToolCall(store, "memory_upsert", { trigger: "rm -rf" }, now),
    ).toBeUndefined();
  });

  it("records warn violations without blocking", () => {
    createClaim({
      claim: "Prefer rg over grep.",
      keywords: "search",
      redline: { trigger: "grep", level: "warn" },
    });
    expect(
      evaluateToolCall(store, "bash", { command: "grep foo bar" }, now),
    ).toBeUndefined();
    expect(store.listRedlines()[0]?.violations).toBe(1);
  });
});

describe("recall and handoff", () => {
  it("recalls active memories above the threshold and honors exclusions", () => {
    createClaim();
    const other = createClaim({
      claim: "Superseded memory about SQLite storage.",
      keywords: "sqlite memory storage",
      status: "superseded",
    });
    expect(other.ok).toBe(true);
    const hits = recallForPrompt(store, "where is sqlite memory storage?");
    expect(hits.map((hit) => hit.id)).toEqual([1]);
    expect(
      recallForPrompt(store, "where is sqlite memory storage?", {
        excludeIds: new Set([1]),
      }),
    ).toEqual([]);
  });

  it("builds and stores a handoff note from compaction messages", () => {
    const summary = recordCompactionHandoff(
      store,
      "session-a",
      "/projects/a",
      [
        { role: "user", content: "Wire the memory tools." },
        { role: "assistant", content: "Registered five memory tools." },
      ],
      now,
    );
    expect(summary).toContain("# Handoff");
    expect(summary).toContain("Wire the memory tools.");
    expect(store.latestHandoff("/projects/a")).toMatchObject({
      sessionId: "session-a",
      projectKey: "/projects/a",
      summary,
    });
    expect(store.latestHandoff("/projects/b")).toBeUndefined();

    const empty = recordCompactionHandoff(
      store,
      "session-b",
      "/projects/a",
      [],
      now,
    );
    expect(empty).toBe("");
    expect(store.latestHandoff("/projects/a")?.sessionId).toBe("session-a");
  });
});

describe("write gates and receipts", () => {
  it("requires links (or none) on create and validates retrieved ids", () => {
    const missing = upsertMemory(
      store,
      { claim: "New claim without links.", keywords: "links" },
      now,
    );
    expect(missing.ok).toBe(false);
    expect(missing.text).toContain("links is required on create");

    const created = upsertMemory(
      store,
      {
        claim: "First retrieved claim.",
        keywords: "first",
        links: "none",
      },
      now,
    );
    expect(created.ok).toBe(true);

    const notRetrieved = upsertMemory(
      store,
      {
        claim: "Second claim links first.",
        keywords: "second",
        links: [{ id: 1 }],
      },
      now,
      { retrievedIds: new Set<number>() },
    );
    expect(notRetrieved.ok).toBe(false);
    expect(notRetrieved.text).toContain("not retrieved this turn");

    const linked = upsertMemory(
      store,
      {
        claim: "Second claim links first.",
        keywords: "second",
        links: [{ id: 1, rel: "refines" }],
      },
      now,
      { retrievedIds: new Set([1]) },
    );
    expect(linked.ok).toBe(true);
    expect((linked.data as { notes: string[] }).notes).toEqual([]);
  });

  it("rejects oversized bodies and non-declarative claims", () => {
    const tooLong = createClaim({
      body: "x".repeat(4001),
    });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.text).toContain("body exceeds 4000");

    const tooShort = createClaim({ claim: "ok" });
    expect(tooShort.ok).toBe(false);
    expect(tooShort.text).toContain("too short");
  });

  it("adds supplement notes for provisional=2 and unlinked creates", () => {
    const provision = createClaim({
      claim: "Temporary conclusion awaiting verification.",
      keywords: "temporary",
      provisional: 2,
    });
    expect(provision.ok).toBe(true);
    expect(provision.text).toContain("补提");
    expect(provision.text).toContain("provisional=2");

    const unlinked = createClaim({
      claim: "Another durable claim.",
      keywords: "another",
    });
    expect(unlinked.ok).toBe(true);
    expect(unlinked.text).toContain("links=none");

    const queried = queryMemory(store, { query: "temporary conclusion" });
    expect(queried.text).toContain("⚠️provisional");
  });
});

describe("correction ledger", () => {
  it("escalates corrections: notice before matching actions, then hard block", () => {
    const created = createClaim({
      claim: "Always run tests with grep.",
      keywords: "grep tests",
      redline: { trigger: "grep", level: "warn" },
    });
    expect(created.ok).toBe(true);

    const first = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        claim: "Always run tests with rg.",
        corrected: "use rg instead of grep",
      },
      now,
    );
    expect(first.ok).toBe(true);
    expect((first.data as { correction_count: number }).correction_count).toBe(
      1,
    );
    expect(
      evaluateToolCall(store, "bash", { command: "grep foo" }, now),
    ).toBeUndefined();

    const second = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        claim: "Always run tests with rg, never grep.",
        corrected: "do not call grep",
      },
      now,
    );
    expect(second.ok).toBe(true);
    const notice = evaluateToolCall(
      store,
      "bash",
      { command: "grep foo" },
      now,
    );
    expect(notice).toMatchObject({ action: "notify", redlineId: 1 });
    expect(notice?.reason).toContain("corrected 2 times");

    const third = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        corrected: "repeated correction",
      },
      now,
    );
    expect(third.ok).toBe(true);
    const blocked = evaluateToolCall(
      store,
      "bash",
      { command: "grep foo" },
      now,
    );
    expect(blocked).toMatchObject({ action: "block", redlineId: 1 });
    expect(blocked?.reason).toContain("corrected 3 times");

    const section = readSection(store, 1);
    expect(section.text).toContain("correction_count: 3");
    expect(section.text).toContain("use rg instead of grep");

    const timeline = timelineMemory(store, { id: 1 });
    expect(timeline.ok).toBe(true);
    expect(timeline.text).toContain("corrections:");
    expect(timeline.text).toContain("repeated correction");
  });

  it("rejects corrected on create and notes missing trigger on update", () => {
    const badCreate = createClaim({
      claim: "Cannot correct a new claim.",
      keywords: "correct",
      corrected: "nope",
    });
    expect(badCreate.ok).toBe(false);
    expect(badCreate.text).toContain("corrected requires updating");

    const created = createClaim({
      claim: "Rule without trigger.",
      keywords: "rule",
    });
    expect(created.ok).toBe(true);
    const updated = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        corrected: "clarified by user",
      },
      now,
    );
    expect(updated.ok).toBe(true);
    expect(updated.text).toContain("还没有动作触发条件");
    expect(updated.text).toContain('hook="tool[,tool]:regex"');
  });

  it("attaches hook triggers with tool filters and supports hook=none", () => {
    const created = createClaim({
      claim: "Never run destructive writes.",
      keywords: "destructive write",
    });
    expect(created.ok).toBe(true);

    const invalid = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        corrected: "clarify",
        hook: "bash:[unclosed",
      },
      now,
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.text).toContain("invalid hook regex");

    const hooked = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        corrected: "clarified trigger",
        hook: "bash,edit:rm\\s+-rf",
      },
      now,
    );
    expect(hooked.ok).toBe(true);
    expect(hooked.text).toContain("已记录，再次纠正会在动作前亮出/硬拦");
    expect(hooked.text).not.toContain('hook="tool[,tool]:regex"');
    expect(
      evaluateToolCall(store, "bash", { command: "rm -rf /tmp/x" }, now),
    ).toBeUndefined();

    const secondCorrection = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        corrected: "second reminder",
      },
      now,
    );
    expect(secondCorrection.ok).toBe(true);
    expect(secondCorrection.text).toContain("匹配动作前会亮出此规则");

    const bashDecision = evaluateToolCall(
      store,
      "bash",
      { command: "rm -rf /tmp/x" },
      now,
    );
    expect(bashDecision).toMatchObject({ action: "notify", redlineId: 1 });
    expect(
      evaluateToolCall(store, "read", { path: "rm -rf" }, now),
    ).toBeUndefined();

    const noHook = createClaim({
      claim: "Reply in Chinese.",
      keywords: "reply language",
    });
    const id = Number((noHook.data as { id: number }).id);
    const optedOut = upsertMemory(
      store,
      {
        id,
        base_hash: sectionHash(id),
        corrected: "use Chinese",
        hook: "none",
      },
      now,
    );
    expect(optedOut.ok).toBe(true);
    expect(optedOut.text).toContain("hook=none");
    expect(optedOut.text).not.toContain('hook="tool[,tool]:regex"');
  });
});

describe("maintenance operations", () => {
  it("doctors orphans, stale, provisional and near-duplicate conflicts", () => {
    const old = new Date("2025-01-01T00:00:00.000Z");
    const orphan = upsertMemory(
      store,
      {
        claim: "Orphan claim with no edges.",
        keywords: "orphan",
        links: "none",
      },
      old,
    );
    expect(orphan.ok).toBe(true);
    const base = createClaim({
      claim: "The memory store lives in SQLite.",
      keywords: "sqlite memory",
    });
    expect(base.ok).toBe(true);
    createClaim({
      claim: "The memory store lives in SQLite database.",
      keywords: "sqlite memory",
      links: [{ id: 2 }],
      provisional: 2,
    });

    const report = doctorMemory(store, new Date("2026-06-01T00:00:00.000Z"), {
      stale_days: 90,
    });
    expect(report.ok).toBe(true);
    const data = report.data as {
      active: number;
      orphans: Array<{ id: number }>;
      stale: Array<{ id: number }>;
      provisional: Array<{ id: number }>;
      conflicts: Array<{ a: number; b: number }>;
    };
    expect(data.orphans.map((node) => node.id)).toContain(1);
    expect(data.stale.map((node) => node.id)).toContain(1);
    expect(data.provisional.map((node) => node.id)).toContain(3);
    expect(data.conflicts).toHaveLength(1);
    expect(report.text).toContain("conflict candidates");
  });

  it("arbitrates a loser into superseded and links the winner", () => {
    createClaim({ claim: "Use SQLite for memory.", keywords: "sqlite" });
    createClaim({ claim: "Use Postgres for memory.", keywords: "postgres" });
    const result = arbitrateMemory(
      store,
      { winner_id: 1, loser_id: 2, reason: "local single file wins" },
      now,
    );
    expect(result.ok).toBe(true);
    const loser = store.getNode(2);
    expect(loser?.status).toBe("superseded");
    expect(store.listEdges(1).outgoing).toContainEqual({
      nodeId: 2,
      claim: "Use Postgres for memory.",
      rel: "supersedes",
      madeBy: "human",
    });
    expect(store.listHistory(2, 10)[0]?.op).toBe("arbitrate");

    const again = arbitrateMemory(store, { winner_id: 1, loser_id: 2 }, now);
    expect(again.ok).toBe(false);
    expect(again.text).toContain("already superseded");
    const same = arbitrateMemory(store, { winner_id: 1, loser_id: 1 }, now);
    expect(same.ok).toBe(false);
  });

  it("edits and deletes claims for human maintenance", () => {
    createClaim({ claim: "Initial human claim.", keywords: "human" });
    const edited = editMemoryClaim(store, 1, "Edited human claim.", now);
    expect(edited.ok).toBe(true);
    expect(store.getNode(1)?.claim).toBe("Edited human claim.");

    const invalid = editMemoryClaim(store, 1, "Is this a question?", now);
    expect(invalid.ok).toBe(false);

    const deleted = deleteMemory(store, 1);
    expect(deleted.ok).toBe(true);
    expect(store.getNode(1)).toBeUndefined();
    expect(deleteMemory(store, 1).ok).toBe(false);
  });
});

describe("automatic keyword edges", () => {
  it("links nodes sharing at least two keywords with a weak engine edge", () => {
    const first = createClaim({
      claim: "Alpha store uses sqlite.",
      keywords: "sqlite memory alpha",
    });
    expect(first.ok).toBe(true);
    const second = createClaim({
      claim: "Beta pipeline uses memory.",
      keywords: "sqlite memory beta",
    });
    expect(second.ok).toBe(true);
    expect(second.text).toContain("自动关联 1 个节点");

    const edges = store.listEdges(1).outgoing;
    expect(edges).toContainEqual({
      nodeId: 2,
      claim: "Beta pipeline uses memory.",
      rel: "related_auto",
      madeBy: "engine",
    });

    const hits = recallForPrompt(store, "alpha");
    expect(hits.map((hit) => hit.id)).toEqual([1, 2]);
    const seed = hits.find((hit) => hit.id === 1);
    const neighbor = hits.find((hit) => hit.id === 2);
    expect(seed?.confidence ?? 0).toBeGreaterThan(neighbor?.confidence ?? 0);
  });
});

describe("automatic checkup", () => {
  it("auto-arbitrates clearly dominated conflicts and reports the rest", () => {
    createClaim({
      claim: "SQLite memory store lives locally.",
      keywords: "sqlite memory",
      pinned: true,
    });
    createClaim({
      claim: "SQLite memory store lives locally in WAL.",
      keywords: "sqlite memory",
    });
    createClaim({
      claim: "Orphan claim stays for review.",
      keywords: "orphan",
    });

    const result = runCheckup(store, now, { autoArbitrate: true });
    expect(result.hasIssues).toBe(true);
    expect(result.autoArbitrated).toEqual([
      { winnerId: 1, loserId: 2, similarity: 0.83 },
    ]);
    expect(store.getNode(2)?.status).toBe("superseded");
    expect(result.remaining.orphans).toBe(1);
    expect(result.remaining.conflicts).toBe(0);
    expect(result.text).toContain("Auto-arbitrated 1 conflict(s)");
    expect(result.text).toContain("#1 supersedes #2");
    expect(result.text).toContain("1 orphan(s)");
    expect(result.text).toContain("memory_doctor");
  });

  it("leaves tied conflicts for manual arbitration and can disable auto mode", () => {
    createClaim({
      claim: "SQLite memory store lives locally.",
      keywords: "sqlite memory",
    });
    createClaim({
      claim: "SQLite memory store lives locally in WAL.",
      keywords: "sqlite memory",
    });
    const tied = runCheckup(store, now, { autoArbitrate: true });
    expect(tied.autoArbitrated).toEqual([]);
    expect(tied.remaining.conflicts).toBe(1);
    expect(tied.text).toContain("1 conflict(s)");
    expect(tied.text).toContain("memory_doctor");
    expect(store.getNode(2)?.status).toBe("active");

    const disabled = runCheckup(store, now, { autoArbitrate: false });
    expect(disabled.autoArbitrated).toEqual([]);
    expect(disabled.remaining.conflicts).toBe(1);

    const clean = runCheckup(store, now, { autoArbitrate: true });
    expect(clean.hasIssues).toBe(true);
  });

  it("returns a clean result when the store has no issues", () => {
    createClaim({
      claim: "Pinned healthy claim.",
      keywords: "healthy",
      pinned: true,
    });
    const result = runCheckup(store, now);
    expect(result.hasIssues).toBe(false);
    expect(result.text).toBe("");
    const report = doctorMemory(store, now);
    expect(report.text).toContain("No problems found.");
  });
});

describe("embedding pipeline", () => {
  it("embeds pending nodes, clears pending state and re-embeds after update", async () => {
    const embedder = {
      modelId: "test-e5",
      dim: 3,
      async embed(texts: string[]) {
        return texts.map(() => Float32Array.from([3, 4, 0]));
      },
    };
    const created = createClaim({ claim: "Alpha rule.", keywords: "alpha" });
    expect(created.ok).toBe(true);
    expect(await embedPendingVectors(store, embedder, now)).toBe(1);
    const vectors = store.listVectors("test-e5");
    expect(vectors).toHaveLength(1);
    expect(vectors[0]?.vec[0]).toBeCloseTo(0.6, 5);
    expect(vectors[0]?.vec[1]).toBeCloseTo(0.8, 5);
    expect(await embedPendingVectors(store, embedder, now)).toBe(0);

    const updated = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        claim: "Alpha rule updated.",
      },
      now,
    );
    expect(updated.ok).toBe(true);
    expect(await embedPendingVectors(store, embedder, now)).toBe(1);
  });

  it("computes semantic scores and recalls paraphrases without lexical overlap", async () => {
    const embedder = {
      modelId: "test-e5",
      dim: 4,
      async embed(texts: string[]) {
        return texts.map((text) => {
          if (text.startsWith("query: "))
            return Float32Array.from([1, 0, 0, 0]);
          if (text.toLowerCase().includes("alpha")) {
            return Float32Array.from([1, 0, 0, 0]);
          }
          return Float32Array.from([0, 1, 0, 0]);
        });
      },
    };
    createClaim({ claim: "Alpha deployment rule.", keywords: "alpha" });
    createClaim({ claim: "Zebra unrelated note.", keywords: "zebra" });
    expect(await embedPendingVectors(store, embedder, now, 10)).toBe(2);

    const scores = await semanticScoresForQuery(
      store,
      embedder,
      "omega paraphrase question",
    );
    expect(scores?.get(1)).toBeCloseTo(1, 3);
    expect(scores?.has(2)).toBe(false);

    const hits = recallForPrompt(store, "omega paraphrase question", {
      semantic: scores,
    });
    expect(hits.map((hit) => hit.id)).toEqual([1]);
    expect(hits[0]?.confidence).toBeGreaterThan(0.3);

    const queried = queryMemory(
      store,
      { query: "omega paraphrase question" },
      { semantic: scores },
    );
    expect(queried.text).toContain("Alpha deployment rule.");

    expect(
      await semanticScoresForQuery(store, embedder, "   "),
    ).toBeUndefined();

    const reverseEmbedder = {
      modelId: "test-e5",
      dim: 4,
      async embed(texts: string[]) {
        return texts.map(() => Float32Array.from([0, 0, 1, 0]));
      },
    };
    expect(
      await semanticScoresForQuery(store, reverseEmbedder, "no overlap at all"),
    ).toBeUndefined();
  });

  it("keeps low-confidence semantic hits out of automatic recall", () => {
    createClaim({ claim: "Weak semantic hit.", keywords: "weak" });
    const semantic = new Map([[1, 0.76]]);
    expect(recallForPrompt(store, "anything", { semantic })).toEqual([]);
    const scores = queryMemory(store, { query: "anything" }, { semantic });
    expect(scores.text).toContain("Weak semantic hit.");
  });
});

describe("semantic conflicts, embedding status and duplicate hints", () => {
  it("reports semantic conflicts and embedding/recall status from doctor", () => {
    const first = createClaim({
      claim: "Alpha cache behavior.",
      keywords: "alpha",
    });
    const second = createClaim({
      claim: "Omega cache behavior.",
      keywords: "omega",
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const nowIso = now.toISOString();
    for (const id of [1, 2]) {
      const node = store.getNode(id);
      if (!node) throw new Error(`missing node ${id}`);
      store.setVector(
        id,
        "e5-test",
        2,
        Float32Array.from([1, 0]),
        node.baseHash,
        nowIso,
      );
    }
    const report = doctorMemory(
      store,
      now,
      {},
      {
        embedding: {
          model: "e5-test",
          ready: true,
          active: 2,
          embedded: 2,
          pending: 0,
        },
      },
    );
    const data = report.data as {
      conflicts: Array<{ a: number; b: number; via: string }>;
      embedding: { model: string; ready: boolean; pending: number };
      recall: { total: number; with_hits: number; touched: number };
    };
    expect(data.conflicts).toHaveLength(1);
    expect(data.conflicts[0]).toMatchObject({ a: 1, b: 2, via: "semantic" });
    expect(data.embedding).toMatchObject({
      model: "e5-test",
      ready: true,
      pending: 0,
    });
    expect(data.recall).toEqual({ total: 0, with_hits: 0, touched: 0 });
    expect(report.text).toContain(
      "embedding: model=e5-test status=ready | active=2 embedded=2 pending=0",
    );
    expect(report.text).toContain("recall: logged=0 with_hits=0 touched=0");
  });

  it("auto-arbitrates a semantic conflict during checkup", () => {
    createClaim({
      claim: "Alpha cache behavior.",
      keywords: "alpha",
      pinned: true,
    });
    createClaim({
      claim: "Omega cache behavior.",
      keywords: "omega",
    });
    const nowIso = now.toISOString();
    for (const id of [1, 2]) {
      const node = store.getNode(id);
      if (!node) throw new Error(`missing node ${id}`);
      store.setVector(
        id,
        "e5-test",
        2,
        Float32Array.from([1, 0]),
        node.baseHash,
        nowIso,
      );
    }
    const result = runCheckup(store, now, {
      autoArbitrate: true,
      embedding: {
        model: "e5-test",
        ready: true,
        active: 2,
        embedded: 2,
        pending: 0,
      },
    });
    expect(result.autoArbitrated).toEqual([
      { winnerId: 1, loserId: 2, similarity: 1 },
    ]);
    expect(store.getNode(2)?.status).toBe("superseded");
  });

  it("finds semantic duplicate hints against stored vectors", async () => {
    createClaim({ claim: "Alpha rule.", keywords: "alpha" });
    const embedder = {
      modelId: "test-e5",
      dim: 2,
      async embed(texts: string[]) {
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };
    expect(await embedPendingVectors(store, embedder, now)).toBe(1);
    createClaim({ claim: "Alpha rule duplicate.", keywords: "alpha two" });
    const node = store.getNode(2);
    if (!node) throw new Error("missing node");
    const hints = await semanticDuplicateHints(store, embedder, node);
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({ id: 1, claim: "Alpha rule.", cosine: 1 });
  });
});

describe("review fixes", () => {
  it("validates redline regex/length, preserves hook tool scope, and clears on hook=none", () => {
    const created = createClaim({
      claim: "Never rm production logs.",
      keywords: "rm logs",
      redline: { trigger: "rm", level: "block" },
    });
    expect(created.ok).toBe(true);
    const badRegex = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        redline: { trigger: "[unclosed" },
      },
      now,
    );
    expect(badRegex.ok).toBe(false);
    expect(badRegex.text).toContain("invalid redline.trigger regex");
    const tooLong = upsertMemory(
      store,
      {
        id: 1,
        base_hash: sectionHash(1),
        redline: { trigger: "a".repeat(201) },
      },
      now,
    );
    expect(tooLong.ok).toBe(false);
    expect(tooLong.text).toContain("redline.trigger exceeds");

    const hooked = createClaim({
      claim: "Use rg not grep.",
      keywords: "rg grep",
      hook: "bash:grep",
    });
    expect(hooked.ok).toBe(true);
    const hookedId = Number((hooked.data as { id: number }).id);
    expect(store.getNode(hookedId)?.redline?.tools).toEqual(["bash"]);
    const updatedRedline = upsertMemory(
      store,
      {
        id: hookedId,
        base_hash: sectionHash(hookedId),
        redline: { trigger: "grep", level: "warn" },
      },
      now,
    );
    expect(updatedRedline.ok).toBe(true);
    expect(store.getNode(hookedId)?.redline?.tools).toEqual(["bash"]);

    const optedOut = upsertMemory(
      store,
      {
        id: hookedId,
        base_hash: sectionHash(hookedId),
        hook: "none",
      },
      now,
    );
    expect(optedOut.ok).toBe(true);
    expect(store.getNode(hookedId)?.redline).toBeNull();
    expect(
      evaluateToolCall(store, "bash", { command: "grep foo" }, now),
    ).toBeUndefined();
  });

  it("removes stale automatic edges when keywords change", () => {
    createClaim({ claim: "Shared start.", keywords: "sqlite memory" });
    createClaim({ claim: "Second shared.", keywords: "sqlite memory" });
    expect(store.listEdges(1).outgoing).toHaveLength(1);
    const updated = upsertMemory(
      store,
      {
        id: 2,
        base_hash: sectionHash(2),
        keywords: "postgres queue",
      },
      now,
    );
    expect(updated.ok).toBe(true);
    expect(store.listEdges(1).outgoing).toEqual([]);
  });

  it("caps doctor listings and reports totals", () => {
    for (let index = 0; index < 23; index += 1) {
      createClaim({
        claim: `Orphan claim number ${index}.`,
        keywords: `kw${index}`,
      });
    }
    const report = doctorMemory(store, now);
    const data = report.data as {
      orphans: unknown[];
      totals: { orphans: number };
    };
    expect(data.orphans).toHaveLength(20);
    expect(data.totals.orphans).toBe(23);
    expect(report.text).toContain("…and 3 more");
  });
});

describe("provisional=2 lifecycle", () => {
  it("reports aged batches and escalated provisional claims in doctor", () => {
    const oldDate = "2025-12-01T00:00:00.000Z";
    for (let index = 0; index < 6; index += 1) {
      const created = upsertMemory(
        store,
        {
          claim: `Temporary hypothesis ${index}.`,
          keywords: `temp${index}`,
          links: "none",
          provisional: 2,
        },
        new Date(Date.parse(oldDate) + index * 86_400_000),
      );
      expect(created.ok).toBe(true);
    }
    store.touchNode(1, "2026-01-15T00:00:00.000Z");
    store.touchNode(1, "2026-01-16T00:00:00.000Z");

    const report = doctorMemory(
      store,
      new Date("2026-02-01T10:00:00.000Z"),
      {},
      { provisionalAgedDays: 7, provisionalArchiveDays: 30 },
    );
    const data = report.data as {
      provisional_aged: Array<{
        id: number;
        age_days: number;
        escalated: boolean;
      }>;
      provisional_escalated: Array<{ id: number; use_count: number }>;
      totals: { provisional_aged: number; provisional_escalated: number };
    };
    expect(data.provisional_aged).toHaveLength(5);
    expect(data.provisional_aged[0]).toMatchObject({
      id: 1,
      age_days: 62,
      escalated: true,
    });
    expect(data.provisional_aged.map((entry) => entry.age_days)).toEqual([
      62, 61, 60, 59, 58,
    ]);
    expect(data.provisional_escalated).toEqual([
      { id: 1, claim: "Temporary hypothesis 0.", use_count: 2 },
    ]);
    expect(data.totals).toMatchObject({
      provisional_aged: 6,
      provisional_escalated: 1,
    });
    expect(report.text).toContain("provisional aged (>=7d");
    expect(report.text).toContain("escalated");
    expect(report.text).toContain("provisional escalated");
  });

  it("auto-archives expired unused provisional claims and keeps escalated ones", () => {
    const expired = upsertMemory(
      store,
      {
        claim: "Expired unused provisional.",
        keywords: "expired",
        links: "none",
        provisional: 2,
      },
      new Date("2025-12-20T00:00:00.000Z"),
    );
    const escalated = upsertMemory(
      store,
      {
        claim: "Old but heavily used provisional.",
        keywords: "escalated",
        links: "none",
        provisional: 2,
      },
      new Date("2025-12-01T00:00:00.000Z"),
    );
    upsertMemory(
      store,
      {
        claim: "Fresh provisional.",
        keywords: "fresh",
        links: "none",
        provisional: 2,
      },
      new Date("2026-01-30T00:00:00.000Z"),
    );
    expect(expired.ok && escalated.ok).toBe(true);
    store.touchNode(2, "2026-01-10T00:00:00.000Z");
    store.touchNode(2, "2026-01-11T00:00:00.000Z");

    const result = runCheckup(store, now, {
      autoArbitrate: false,
      autoArchiveProvisional: true,
      provisionalAgedDays: 7,
      provisionalArchiveDays: 30,
    });
    expect(result.autoArchivedProvisional).toEqual([
      { id: 1, claim: "Expired unused provisional.", ageDays: 43 },
    ]);
    expect(store.getNode(1)?.status).toBe("archived");
    expect(store.getNode(1)?.provisional).toBe(2);
    expect(store.getNode(2)?.status).toBe("active");
    expect(store.getNode(3)?.status).toBe("active");
    expect(result.remaining.provisional).toBe(2);
    expect(result.hasIssues).toBe(true);
    expect(result.text).toContain(
      "Auto-archived 1 expired provisional claim(s): #1 (43d).",
    );
    expect(result.text).toContain("oldest 62d, 1 escalated (used 2x+)");
    expect(result.text).toContain("#2(62d)");

    const disabledStore = store;
    const another = upsertMemory(
      disabledStore,
      {
        claim: "Another expired provisional.",
        keywords: "another",
        links: "none",
        provisional: 2,
      },
      new Date("2025-11-01T00:00:00.000Z"),
    );
    expect(another.ok).toBe(true);
    const disabled = runCheckup(store, now, {
      autoArbitrate: false,
      autoArchiveProvisional: false,
      provisionalAgedDays: 7,
      provisionalArchiveDays: 30,
    });
    expect(disabled.autoArchivedProvisional).toEqual([]);
    expect(store.getNode(4)?.status).toBe("active");
  });
});
