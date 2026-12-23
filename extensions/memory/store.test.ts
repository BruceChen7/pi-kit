import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./store.ts";

let dir: string;
let dbPath: string;
let store: MemoryStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-store-"));
  dbPath = path.join(dir, "memory.db");
  store = MemoryStore.open(dbPath);
});

afterEach(() => {
  try {
    store.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function create(claim = "Use SQLite for memory.") {
  return store.createNode({
    claim,
    keywords: "sqlite memory",
    body: "",
    anchors: "",
    now: "2026-01-01T00:00:00.000Z",
  });
}

describe("node storage", () => {
  it("creates a node with a computed hash and create history", () => {
    const node = create();
    expect(node.id).toBe(1);
    expect(node.claim).toBe("Use SQLite for memory.");
    expect(node.baseHash).toMatch(/^[0-9a-f]{16}$/);
    expect(node.status).toBe("active");
    expect(node.pinned).toBe(false);
    expect(node.redline).toBeNull();
    expect(store.findNodeByClaim("Use SQLite for memory.")?.id).toBe(1);
    const history = store.listHistory(1, 10);
    expect(history[0]?.op).toBe("create");
  });

  it("updates a node, changes its hash and records before/after history", () => {
    const node = create();
    const updated = store.updateNode(node.id, {
      claim: "Use SQLite WAL for memory.",
      keywords: "sqlite wal",
      body: "details",
      anchors: "src/db.ts:1",
      status: "active",
      provisional: 0,
      now: "2026-01-02T00:00:00.000Z",
    });
    expect(updated.baseHash).not.toBe(node.baseHash);
    expect(updated.claim).toBe("Use SQLite WAL for memory.");
    expect(updated.body).toBe("details");
    expect(updated.updatedAt).toBe("2026-01-02T00:00:00.000Z");
    const history = store.listHistory(node.id, 10);
    expect(history.map((entry) => entry.op)).toEqual(["update", "create"]);
    expect(history[0]?.before).toContain("Use SQLite for memory.");
    expect(history[0]?.after).toContain("Use SQLite WAL for memory.");
  });

  it("filters nodes by status and keeps all nodes listable", () => {
    const active = create("Active claim.");
    const superseded = store.createNode({
      claim: "Old claim.",
      keywords: "old",
      body: "",
      anchors: "",
      status: "superseded",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(store.listNodes("active").map((n) => n.id)).toEqual([active.id]);
    expect(store.listNodes("superseded").map((n) => n.id)).toEqual([
      superseded.id,
    ]);
    expect(store.listNodes("all")).toHaveLength(2);
  });

  it("tracks touches and orders hot memories by recent use", () => {
    const first = create("First claim.");
    const second = create("Second claim.");
    expect(store.touchNode(999, "2026-01-03T00:00:00.000Z")).toBeUndefined();
    const touched = store.touchNode(first.id, "2026-01-03T00:00:00.000Z");
    expect(touched?.useCount).toBe(1);
    expect(touched?.lastUsedAt).toBe("2026-01-03T00:00:00.000Z");
    store.touchNode(second.id, "2026-01-02T00:00:00.000Z");
    expect(store.listHot(10).map((n) => n.id)).toEqual([first.id, second.id]);
  });

  it("puts pinned nodes first in the hot listing", () => {
    const first = create("First claim.");
    const second = create("Second claim.");
    store.setPinned(second.id, true, "rule", "2026-01-02T00:00:00.000Z");
    expect(store.listHot(10).map((n) => n.id)).toEqual([second.id, first.id]);
  });

  it("persists across reopen", () => {
    const node = create();
    store.close();
    store = MemoryStore.open(dbPath);
    expect(store.getNode(node.id)?.claim).toBe("Use SQLite for memory.");
  });
});

describe("pinned and redlines", () => {
  it("pins, unpins and lists pinned active nodes", () => {
    const node = create();
    store.setPinned(node.id, true, "always inject", "2026-01-02T00:00:00.000Z");
    expect(store.listPinned().map((n) => n.id)).toEqual([node.id]);
    expect(store.getNode(node.id)?.pinReason).toBe("always inject");
    store.setPinned(node.id, false, "", "2026-01-03T00:00:00.000Z");
    expect(store.listPinned()).toEqual([]);
  });

  it("stores redlines, updates them and records violations", () => {
    const node = create("Never run rm -rf outside tmp.");
    store.setRedline(
      node.id,
      {
        triggerPattern: "rm\\s+-rf",
        tools: ["bash"],
        correctAction: "Ask first.",
        level: "block",
      },
      "2026-01-02T00:00:00.000Z",
    );
    store.recordViolation(node.id, "2026-01-03T00:00:00.000Z");
    const redlines = store.listRedlines();
    expect(redlines).toHaveLength(1);
    expect(redlines[0]).toMatchObject({
      nodeId: node.id,
      claim: "Never run rm -rf outside tmp.",
      triggerPattern: "rm\\s+-rf",
      tools: ["bash"],
      correctAction: "Ask first.",
      level: "block",
      violations: 1,
      lastViolatedAt: "2026-01-03T00:00:00.000Z",
    });
    expect(store.getNode(node.id)?.redline?.level).toBe("block");

    store.setRedline(node.id, null, "2026-01-04T00:00:00.000Z");
    expect(store.listRedlines()).toEqual([]);
    expect(store.getNode(node.id)?.redline).toBeNull();
  });
});

describe("edges", () => {
  it("adds and reads outgoing/incoming edges", () => {
    const a = create("A claim.");
    const b = create("B claim.");
    store.addEdge(a.id, b.id, "supports", "2026-01-02T00:00:00.000Z");
    store.addEdge(a.id, b.id, "supports", "2026-01-02T00:00:00.000Z");
    expect(store.listEdges(a.id).outgoing).toEqual([
      { nodeId: b.id, claim: "B claim.", rel: "supports", madeBy: "human" },
    ]);
    expect(store.listEdges(b.id).incoming).toEqual([
      { nodeId: a.id, claim: "A claim.", rel: "supports", madeBy: "human" },
    ]);
  });

  it("stores engine-made edges with custom weight", () => {
    const a = create("A claim.");
    const b = create("B claim.");
    store.addEdge(a.id, b.id, "related_auto", "2026-01-02T00:00:00.000Z", {
      madeBy: "engine",
      weight: 0.5,
    });
    expect(store.listAllEdges()).toEqual([
      {
        src: a.id,
        dst: b.id,
        rel: "related_auto",
        weight: 0.5,
        madeBy: "engine",
      },
    ]);
    expect(store.listEdges(a.id).outgoing[0]?.madeBy).toBe("engine");
  });

  it("rejects edges to missing nodes via foreign key enforcement", () => {
    const a = create();
    expect(() =>
      store.addEdge(a.id, 123, "relates", "2026-01-02T00:00:00.000Z"),
    ).toThrow();
  });
});

describe("handoffs", () => {
  it("scopes the latest handoff by project key", () => {
    expect(store.latestHandoff("/projects/a")).toBeUndefined();
    store.saveHandoff(
      "s1",
      "/projects/a",
      "# Handoff\nfirst",
      "2026-01-01T00:00:00.000Z",
    );
    store.saveHandoff(
      "s2",
      "/projects/b",
      "# Handoff\nother project",
      "2026-01-02T00:00:00.000Z",
    );
    store.saveHandoff(
      "s3",
      "/projects/a",
      "# Handoff\nsecond a",
      "2026-01-03T00:00:00.000Z",
    );
    expect(store.latestHandoff("/projects/a")).toEqual({
      sessionId: "s3",
      projectKey: "/projects/a",
      summary: "# Handoff\nsecond a",
      createdAt: "2026-01-03T00:00:00.000Z",
    });
    expect(store.latestHandoff("/projects/b")?.summary).toBe(
      "# Handoff\nother project",
    );
    expect(store.latestHandoff("/projects/c")).toBeUndefined();
  });

  it("migrates a legacy handoffs table without project_key", () => {
    const legacyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-memory-legacy-"),
    );
    const legacyPath = path.join(legacyDir, "memory.db");
    try {
      const legacyDb = new DatabaseSync(legacyPath);
      legacyDb.exec(
        "CREATE TABLE handoffs (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, created_at TEXT NOT NULL, summary TEXT NOT NULL)",
      );
      legacyDb
        .prepare(
          "INSERT INTO handoffs (session_id, created_at, summary) VALUES (?, ?, ?)",
        )
        .run("old", "2026-01-01T00:00:00.000Z", "legacy summary");
      legacyDb.close();

      const migrated = MemoryStore.open(legacyPath);
      try {
        expect(migrated.latestHandoff("")).toEqual({
          sessionId: "old",
          projectKey: "",
          summary: "legacy summary",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        migrated.saveHandoff(
          "new",
          "/projects/a",
          "fresh",
          "2026-01-02T00:00:00.000Z",
        );
        expect(migrated.latestHandoff("/projects/a")?.summary).toBe("fresh");
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe("vector store", () => {
  it("stores, lists and invalidates node vectors by model and content hash", () => {
    const node = create();
    expect(store.pendingEmbeddingNodes("model-a", 10).map((n) => n.id)).toEqual(
      [node.id],
    );
    const vec = Float32Array.from([0.6, 0.8]);
    store.setVector(node.id, "model-a", 2, vec, node.baseHash, "2026-01-01");
    expect(store.listVectors("model-a")).toEqual([{ nodeId: node.id, vec }]);
    expect(store.listVectors("model-b")).toEqual([]);
    expect(store.pendingEmbeddingNodes("model-a", 10)).toEqual([]);
    expect(store.pendingEmbeddingNodes("model-b", 10).map((n) => n.id)).toEqual(
      [node.id],
    );

    const updated = store.updateNode(node.id, {
      claim: "Updated claim.",
      keywords: "sqlite memory",
      body: "",
      anchors: "",
      status: "active",
      provisional: 0,
      now: "2026-01-02T00:00:00.000Z",
    });
    expect(store.pendingEmbeddingNodes("model-a", 10).map((n) => n.id)).toEqual(
      [node.id],
    );
    store.setVector(
      node.id,
      "model-a",
      2,
      vec,
      updated.baseHash,
      "2026-01-02T00:00:00.000Z",
    );
    expect(store.pendingEmbeddingNodes("model-a", 10)).toEqual([]);

    store.deleteNode(node.id);
    expect(store.listVectors("model-a")).toEqual([]);
  });

  it("caches vector snapshots and invalidates on writes", () => {
    const node = create();
    store.setVector(
      node.id,
      "model-a",
      2,
      Float32Array.from([1, 0]),
      node.baseHash,
      "2026-01-01",
    );
    const first = store.listVectors("model-a");
    expect(store.listVectors("model-a")).toBe(first);
    store.setVector(
      node.id,
      "model-a",
      2,
      Float32Array.from([0, 1]),
      node.baseHash,
      "2026-01-02",
    );
    expect(store.listVectors("model-a")).not.toBe(first);
  });
});

describe("embedding coverage and recall log", () => {
  it("computes active embedding coverage and pending nodes", () => {
    const first = create("First claim.");
    create("Second claim.");
    expect(store.embeddingCoverage("m1")).toEqual({
      active: 2,
      embedded: 0,
      pending: 2,
    });
    store.setVector(
      first.id,
      "m1",
      2,
      Float32Array.from([1, 0]),
      first.baseHash,
      "2026-01-01",
    );
    expect(store.embeddingCoverage("m1")).toEqual({
      active: 2,
      embedded: 1,
      pending: 1,
    });
    expect(store.embeddingCoverage("m2")).toEqual({
      active: 2,
      embedded: 0,
      pending: 2,
    });
  });

  it("records recall queries, marks later touches and reports stats", () => {
    expect(store.recallStats()).toEqual({ total: 0, withHits: 0, touched: 0 });
    store.recordRecall({
      at: "2026-01-01T00:00:00.000Z",
      source: "query",
      query: "q1",
      hits: [{ id: 1, score: 0.9, confidence: 0.8 }],
    });
    store.recordRecall({
      at: "2026-01-01T00:00:01.000Z",
      source: "auto_recall",
      query: "q2",
      hits: [],
    });
    expect(store.recallStats()).toEqual({ total: 2, withHits: 1, touched: 0 });
    expect(store.markRecallTouched(1, "2026-01-01T00:00:02.000Z")).toBe(true);
    expect(store.recallStats()).toEqual({ total: 2, withHits: 1, touched: 1 });
    expect(store.markRecallTouched(1, "2026-01-01T00:00:03.000Z")).toBe(false);
  });

  it("marks multiple touched nodes from the same recall row", () => {
    store.recordRecall({
      at: "2026-01-01T00:00:00.000Z",
      source: "auto_recall",
      query: "q",
      hits: [{ id: 1 }, { id: 2 }],
    });
    expect(store.markRecallTouched(1, "2026-01-01T00:00:02.000Z")).toBe(true);
    expect(store.markRecallTouched(2, "2026-01-01T00:00:03.000Z")).toBe(true);
    expect(store.recallStats().touched).toBe(1);
  });
});

describe("meta store", () => {
  it("reads, writes and overwrites metadata keys", () => {
    expect(store.getMeta("last_checkup_at")).toBeUndefined();
    store.setMeta("last_checkup_at", "2026-01-01T00:00:00.000Z");
    expect(store.getMeta("last_checkup_at")).toBe("2026-01-01T00:00:00.000Z");
    store.setMeta("last_checkup_at", "2026-01-02T00:00:00.000Z");
    expect(store.getMeta("last_checkup_at")).toBe("2026-01-02T00:00:00.000Z");
  });
});

describe("schema migrations", () => {
  it("adds correction, hook, redline tools and edge maker columns to a P0 database", () => {
    const legacyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "pi-memory-legacy-p0-"),
    );
    const legacyPath = path.join(legacyDir, "memory.db");
    try {
      const legacyDb = new DatabaseSync(legacyPath);
      legacyDb.exec(`
        CREATE TABLE nodes (
          id INTEGER PRIMARY KEY,
          claim TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          keywords TEXT NOT NULL DEFAULT '',
          anchors TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          provisional INTEGER NOT NULL DEFAULT 0,
          base_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_used_at TEXT,
          use_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE edges (
          src INTEGER NOT NULL,
          dst INTEGER NOT NULL,
          rel TEXT NOT NULL DEFAULT 'relates',
          weight REAL NOT NULL DEFAULT 1.0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (src, dst, rel)
        );
        CREATE TABLE redlines (
          node_id INTEGER PRIMARY KEY,
          trigger_pattern TEXT NOT NULL,
          correct_action TEXT NOT NULL DEFAULT '',
          level TEXT NOT NULL DEFAULT 'block',
          violations INTEGER NOT NULL DEFAULT 0,
          last_violated_at TEXT
        );
        INSERT INTO nodes (claim, keywords, base_hash, created_at, updated_at)
          VALUES ('Legacy claim.', 'legacy', 'abc', '2026-01-01', '2026-01-01');
        INSERT INTO redlines (node_id, trigger_pattern, correct_action)
          VALUES (1, 'rm', 'Ask.');
        INSERT INTO edges (src, dst, rel, created_at) VALUES (1, 1, 'relates', '2026-01-01');
      `);
      legacyDb.close();

      const migrated = MemoryStore.open(legacyPath);
      try {
        const node = migrated.getNode(1);
        expect(node?.correctionCount).toBe(0);
        expect(node?.hookOptOut).toBe(false);
        expect(node?.redline).toMatchObject({
          triggerPattern: "rm",
          tools: [],
        });
        expect(migrated.listRedlines()[0]).toMatchObject({
          nodeId: 1,
          tools: [],
          correctionCount: 0,
        });
        expect(migrated.listAllEdges()[0]).toMatchObject({
          src: 1,
          dst: 1,
          rel: "relates",
          madeBy: "human",
          weight: 1,
        });
        migrated.recordCorrection(1, "fixed", "2026-01-02T00:00:00.000Z");
        expect(migrated.getNode(1)?.correctionCount).toBe(1);
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe("provisional archiving", () => {
  it("archives an active provisional node and records history", () => {
    const node = store.createNode({
      claim: "Temporary claim.",
      keywords: "temp",
      body: "",
      anchors: "",
      provisional: 2,
      now: "2026-01-01T00:00:00.000Z",
    });
    const archived = store.archiveProvisional(
      node.id,
      35,
      30,
      "2026-02-05T00:00:00.000Z",
    );
    expect(archived?.status).toBe("archived");
    const history = store.listHistory(node.id, 5)[0];
    expect(history?.op).toBe("provisional_archive");
    expect(history?.after).toContain('"archive_days":30');
    expect(
      store.archiveProvisional(node.id, 35, 30, "2026-02-06T00:00:00.000Z"),
    ).toBeUndefined();
  });
});

describe("concurrency and status guards", () => {
  it("rejects duplicate claims at the database level", () => {
    create("Unique claim.");
    expect(() =>
      store.createNode({
        claim: "Unique claim.",
        keywords: "dup",
        body: "",
        anchors: "",
        now: "2026-01-01T00:00:00.000Z",
      }),
    ).toThrow();
  });

  it("enforces expected base_hash on conditional updates and rolls back transactions", () => {
    const node = create();
    expect(() =>
      store.updateNode(
        node.id,
        {
          claim: "Changed claim.",
          keywords: "sqlite memory",
          body: "",
          anchors: "",
          status: "active",
          provisional: 0,
          now: "2026-01-02T00:00:00.000Z",
        },
        "0000000000000000",
      ),
    ).toThrow("stale base_hash");
    expect(store.getNode(node.id)?.claim).toBe("Use SQLite for memory.");

    expect(() =>
      store.withTransaction(() => {
        create("Rollback claim.");
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(store.findNodeByClaim("Rollback claim.")).toBeUndefined();
  });

  it("clears redlines on hook=none and resets the flag when a hook is attached", () => {
    const node = create();
    store.setRedline(
      node.id,
      {
        triggerPattern: "rm",
        tools: ["bash"],
        correctAction: "ask",
        level: "block",
      },
      "2026-01-02T00:00:00.000Z",
    );
    store.setHookOptOut(node.id, "2026-01-03T00:00:00.000Z");
    expect(store.listRedlines()).toEqual([]);
    expect(store.getNode(node.id)?.hookOptOut).toBe(true);
    store.setRedline(
      node.id,
      {
        triggerPattern: "edit",
        tools: ["bash"],
        correctAction: "ask",
        level: "warn",
      },
      "2026-01-04T00:00:00.000Z",
    );
    expect(store.getNode(node.id)?.hookOptOut).toBe(false);
    expect(store.listRedlines()).toHaveLength(1);
  });

  it("ignores superseded nodes in redlines and hot listings", () => {
    const active = create("Active claim.");
    const superseded = store.createNode({
      claim: "Old claim.",
      keywords: "old",
      body: "",
      anchors: "",
      status: "superseded",
      now: "2026-01-01T00:00:00.000Z",
    });
    store.setRedline(
      superseded.id,
      {
        triggerPattern: "rm",
        tools: [],
        correctAction: "ask",
        level: "block",
      },
      "2026-01-02T00:00:00.000Z",
    );
    expect(store.listRedlines()).toEqual([]);
    expect(store.listHot(10).map((node) => node.id)).toEqual([active.id]);
  });
});
