import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  computeBaseHash,
  isNodeStatus,
  type MemoryNode,
  type NodeContent,
  type NodeStatus,
  parseKeywords,
  type RecallStats,
  type RedlineLevel,
  snapshotNodeContent,
} from "./core.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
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
  use_count INTEGER NOT NULL DEFAULT 0,
  correction_count INTEGER NOT NULL DEFAULT 0,
  hook_opt_out INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);
CREATE INDEX IF NOT EXISTS idx_nodes_claim ON nodes(claim);

CREATE TABLE IF NOT EXISTS edges (
  src INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  dst INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  rel TEXT NOT NULL DEFAULT 'relates',
  weight REAL NOT NULL DEFAULT 1.0,
  made_by TEXT NOT NULL DEFAULT 'human',
  created_at TEXT NOT NULL,
  PRIMARY KEY (src, dst, rel)
);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY,
  node_id INTEGER REFERENCES nodes(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  op TEXT NOT NULL,
  before TEXT,
  after TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_node ON history(node_id, id);

CREATE TABLE IF NOT EXISTS corrections (
  id INTEGER PRIMARY KEY,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  note TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_corrections_node ON corrections(node_id, id);

CREATE TABLE IF NOT EXISTS pinned (
  node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS redlines (
  node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  trigger_pattern TEXT NOT NULL,
  tools TEXT NOT NULL DEFAULT '',
  correct_action TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'block',
  violations INTEGER NOT NULL DEFAULT 0,
  last_violated_at TEXT
);

CREATE TABLE IF NOT EXISTS recall_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  source TEXT NOT NULL,
  query TEXT NOT NULL,
  hit_count INTEGER NOT NULL,
  top_score REAL,
  top_confidence REAL,
  hit_ids TEXT NOT NULL,
  touched_node INTEGER,
  touched_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_recall_log_touched ON recall_log(touched_node, id);

CREATE TABLE IF NOT EXISTS vectors (
  node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  src_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vectors_model ON vectors(model);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS handoffs (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  summary TEXT NOT NULL
);
`;

const NODE_SELECT = `
SELECT n.id, n.claim, n.body, n.keywords, n.anchors, n.status, n.provisional,
       n.base_hash, n.created_at, n.updated_at, n.last_used_at, n.use_count,
       n.correction_count, n.hook_opt_out,
       p.node_id AS pinned_node_id, COALESCE(p.reason, '') AS pin_reason,
       r.node_id AS redline_node_id, r.trigger_pattern AS rl_trigger_pattern,
       r.tools AS rl_tools,
       r.correct_action AS rl_correct_action, r.level AS rl_level,
       r.violations AS rl_violations, r.last_violated_at AS rl_last_violated_at
FROM nodes n
LEFT JOIN pinned p ON p.node_id = n.id
LEFT JOIN redlines r ON r.node_id = n.id
`;

type Row = Record<string, unknown>;

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function floatsToBlob(vec: Float32Array): Uint8Array {
  const copy = new Uint8Array(vec.byteLength);
  copy.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  return copy;
}

function blobToFloats(blob: unknown): Float32Array {
  if (!(blob instanceof Uint8Array)) return new Float32Array(0);
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

function parseTools(value: unknown): string[] {
  return asString(value).split(",").filter(Boolean);
}

function parseLevel(value: unknown): RedlineLevel {
  return asString(value) === "warn" ? "warn" : "block";
}

function mapNode(row: Row): MemoryNode {
  const statusValue = asString(row.status);
  const status: NodeStatus = isNodeStatus(statusValue) ? statusValue : "active";
  const levelValue = asString(row.rl_level);
  const redline =
    row.redline_node_id != null
      ? {
          triggerPattern: asString(row.rl_trigger_pattern),
          tools: parseTools(row.rl_tools),
          correctAction: asString(row.rl_correct_action),
          level: parseLevel(levelValue),
          violations: asNumber(row.rl_violations),
          lastViolatedAt: asNullableString(row.rl_last_violated_at),
        }
      : null;
  return {
    id: asNumber(row.id),
    claim: asString(row.claim),
    body: asString(row.body),
    keywords: asString(row.keywords),
    anchors: asString(row.anchors),
    status,
    provisional: asNumber(row.provisional),
    baseHash: asString(row.base_hash),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    lastUsedAt: asNullableString(row.last_used_at),
    useCount: asNumber(row.use_count),
    pinned: row.pinned_node_id != null,
    pinReason: asString(row.pin_reason),
    redline,
    correctionCount: asNumber(row.correction_count),
    hookOptOut: asNumber(row.hook_opt_out) === 1,
  };
}

export type EdgeView = {
  nodeId: number;
  claim: string;
  rel: string;
  madeBy: string;
};

export type HistoryView = {
  id: number;
  at: string;
  op: string;
  before: string | null;
  after: string | null;
};

export type RedlineView = {
  nodeId: number;
  claim: string;
  triggerPattern: string;
  correctAction: string;
  tools: string[];
  level: RedlineLevel;
  violations: number;
  lastViolatedAt: string | null;
  correctionCount: number;
};

export type CorrectionView = {
  id: number;
  at: string;
  note: string;
};

export type StoredVector = {
  nodeId: number;
  vec: Float32Array;
};

export type EdgeRow = {
  src: number;
  dst: number;
  rel: string;
  weight: number;
  madeBy: string;
};

export type HandoffView = {
  sessionId: string;
  projectKey: string;
  summary: string;
  createdAt: string;
};

export type CreateNodeInput = NodeContent & {
  status?: NodeStatus;
  provisional?: number;
  now: string;
};

export type UpdateNodeInput = NodeContent & {
  status: NodeStatus;
  provisional: number;
  now: string;
};

export type RedlineInput = {
  triggerPattern: string;
  tools?: string[];
  correctAction: string;
  level: RedlineLevel;
};

export class DuplicateClaimError extends Error {
  readonly existingId: number;

  constructor(existingId: number) {
    super(
      `duplicate claim: memory #${existingId} already records this proposition`,
    );
    this.existingId = existingId;
  }
}

function sleepSync(ms: number): void {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(wait, 0, 0, ms);
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(
    message,
  );
}

export class MemoryStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private txDepth = 0;
  private vectorRev = 0;
  private vectorCache: { key: string; vectors: StoredVector[] } | null = null;
  private nodeRev = 0;
  private keywordIndexCache: {
    key: string;
    index: Map<string, Set<number>>;
  } | null = null;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(dbPath: string): MemoryStore {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 3000");
    db.exec(SCHEMA);
    try {
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_claim_unique ON nodes(claim)",
      );
    } catch {
      /* legacy databases may contain duplicate claims */
    }
    const store = new MemoryStore(db);
    store.ensureColumn(
      "nodes",
      "correction_count",
      "correction_count INTEGER NOT NULL DEFAULT 0",
    );
    store.ensureColumn(
      "nodes",
      "hook_opt_out",
      "hook_opt_out INTEGER NOT NULL DEFAULT 0",
    );
    store.ensureColumn("redlines", "tools", "tools TEXT NOT NULL DEFAULT ''");
    store.ensureColumn(
      "edges",
      "made_by",
      "made_by TEXT NOT NULL DEFAULT 'human'",
    );
    store.ensureColumn(
      "handoffs",
      "project_key",
      "project_key TEXT NOT NULL DEFAULT ''",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_handoffs_project ON handoffs(project_key, id)",
    );
    return store;
  }

  private ensureColumn(
    table: string,
    column: string,
    definition: string,
  ): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Row[];
    if (columns.some((row) => asString(row.name) === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  withTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      this.txDepth += 1;
      try {
        this.db.exec("BEGIN IMMEDIATE");
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* transaction was not active */
        }
        if (isBusyError(error) && attempt < maxAttempts - 1) {
          sleepSync(100 * (attempt + 1));
          continue;
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    }
    throw new Error("unreachable transaction retry state");
  }

  private transaction<T>(fn: () => T): T {
    return this.withTransaction(fn);
  }

  private recordHistory(
    nodeId: number,
    op: string,
    before: string | null,
    after: string | null,
    at: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO history (node_id, at, op, before, after) VALUES (?, ?, ?, ?, ?)",
      )
      .run(nodeId, at, op, before, after);
  }

  private getNodeRow(id: number): Row | undefined {
    const row = this.db.prepare(`${NODE_SELECT} WHERE n.id = ?`).get(id) as
      | Row
      | undefined;
    return row;
  }

  getNode(id: number): MemoryNode | undefined {
    const row = this.getNodeRow(id);
    return row ? mapNode(row) : undefined;
  }

  findNodeByClaim(claim: string): MemoryNode | undefined {
    const row = this.db
      .prepare(`${NODE_SELECT} WHERE n.claim = ? LIMIT 1`)
      .get(claim) as Row | undefined;
    return row ? mapNode(row) : undefined;
  }

  listNodes(status?: NodeStatus | "all"): MemoryNode[] {
    const rows = (
      status && status !== "all"
        ? this.db
            .prepare(`${NODE_SELECT} WHERE n.status = ? ORDER BY n.id`)
            .all(status)
        : this.db.prepare(`${NODE_SELECT} ORDER BY n.id`).all()
    ) as Row[];
    return rows.map(mapNode);
  }

  listPinned(): MemoryNode[] {
    const rows = this.db
      .prepare(
        `${NODE_SELECT} WHERE p.node_id IS NOT NULL AND n.status = 'active' ORDER BY p.added_at, n.id`,
      )
      .all() as Row[];
    return rows.map(mapNode);
  }

  listHot(limit: number): MemoryNode[] {
    const rows = this.db
      .prepare(
        `${NODE_SELECT}
         WHERE n.status = 'active'
         ORDER BY
           CASE WHEN p.node_id IS NULL THEN 1 ELSE 0 END,
           CASE WHEN n.last_used_at IS NULL THEN 1 ELSE 0 END,
           n.last_used_at DESC,
           n.use_count DESC,
           n.updated_at DESC,
           n.id ASC
         LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map(mapNode);
  }

  createNode(input: CreateNodeInput): MemoryNode {
    const status = input.status ?? "active";
    const provisional = input.provisional ?? 0;
    const baseHash = computeBaseHash(input);
    return this.transaction(() => {
      const duplicate = this.db
        .prepare("SELECT id FROM nodes WHERE claim = ? LIMIT 1")
        .get(input.claim) as Row | undefined;
      if (duplicate) {
        throw new DuplicateClaimError(asNumber(duplicate.id));
      }
      const result = this.db
        .prepare(
          `INSERT INTO nodes
             (claim, body, keywords, anchors, status, provisional, base_hash, created_at, updated_at, use_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          input.claim,
          input.body,
          input.keywords,
          input.anchors,
          status,
          provisional,
          baseHash,
          input.now,
          input.now,
        );
      const id = Number(result.lastInsertRowid);
      this.nodeRev += 1;
      this.recordHistory(
        id,
        "create",
        null,
        snapshotNodeContent({ ...input, status, provisional }),
        input.now,
      );
      const created = this.getNode(id);
      if (!created) {
        throw new Error(`created node #${id} disappeared`);
      }
      return created;
    });
  }

  updateNode(
    id: number,
    input: UpdateNodeInput,
    expectedBaseHash?: string,
  ): MemoryNode {
    const before = this.getNode(id);
    if (!before) {
      throw new Error(`memory node #${id} not found`);
    }
    const baseHash = computeBaseHash(input);
    return this.transaction(() => {
      const result = expectedBaseHash
        ? this.db
            .prepare(
              `UPDATE nodes
               SET claim = ?, body = ?, keywords = ?, anchors = ?, status = ?,
                   provisional = ?, base_hash = ?, updated_at = ?
               WHERE id = ? AND base_hash = ?`,
            )
            .run(
              input.claim,
              input.body,
              input.keywords,
              input.anchors,
              input.status,
              input.provisional,
              baseHash,
              input.now,
              id,
              expectedBaseHash,
            )
        : this.db
            .prepare(
              `UPDATE nodes
               SET claim = ?, body = ?, keywords = ?, anchors = ?, status = ?,
                   provisional = ?, base_hash = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(
              input.claim,
              input.body,
              input.keywords,
              input.anchors,
              input.status,
              input.provisional,
              baseHash,
              input.now,
              id,
            );
      if (Number(result.changes) === 0) {
        throw new Error("stale base_hash: node changed concurrently");
      }
      this.nodeRev += 1;
      if (baseHash !== before.baseHash) {
        this.db.prepare("DELETE FROM vectors WHERE node_id = ?").run(id);
        this.vectorRev += 1;
      }
      this.recordHistory(
        id,
        "update",
        snapshotNodeContent(before),
        snapshotNodeContent(input),
        input.now,
      );
      const updated = this.getNode(id);
      if (!updated) {
        throw new Error(`updated node #${id} disappeared`);
      }
      return updated;
    });
  }

  touchNode(id: number, at: string): MemoryNode | undefined {
    const result = this.db
      .prepare(
        "UPDATE nodes SET use_count = use_count + 1, last_used_at = ? WHERE id = ?",
      )
      .run(at, id);
    if (Number(result.changes) === 0) return undefined;
    return this.getNode(id);
  }

  setPinned(id: number, pinned: boolean, reason: string, at: string): void {
    this.transaction(() => {
      if (pinned) {
        this.db
          .prepare(
            `INSERT INTO pinned (node_id, added_at, reason) VALUES (?, ?, ?)
             ON CONFLICT(node_id) DO UPDATE SET reason = excluded.reason`,
          )
          .run(id, at, reason);
        this.recordHistory(id, "pin", null, reason, at);
      } else {
        this.db.prepare("DELETE FROM pinned WHERE node_id = ?").run(id);
        this.recordHistory(id, "unpin", null, null, at);
      }
    });
  }

  setRedline(id: number, redline: RedlineInput | null, at: string): void {
    this.transaction(() => {
      if (redline) {
        this.db
          .prepare("UPDATE nodes SET hook_opt_out = 0 WHERE id = ?")
          .run(id);
        this.db
          .prepare(
            `INSERT INTO redlines (node_id, trigger_pattern, tools, correct_action, level)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(node_id) DO UPDATE SET
               trigger_pattern = excluded.trigger_pattern,
               tools = excluded.tools,
               correct_action = excluded.correct_action,
               level = excluded.level`,
          )
          .run(
            id,
            redline.triggerPattern,
            (redline.tools ?? []).join(","),
            redline.correctAction,
            redline.level,
          );
        this.recordHistory(id, "redline", null, JSON.stringify(redline), at);
      } else {
        this.db.prepare("DELETE FROM redlines WHERE node_id = ?").run(id);
        this.recordHistory(id, "redline_clear", null, null, at);
      }
    });
  }

  addEdge(
    src: number,
    dst: number,
    rel: string,
    at: string,
    options: { madeBy?: string; weight?: number } = {},
  ): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO edges (src, dst, rel, weight, made_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(src, dst, rel) DO NOTHING`,
      )
      .run(src, dst, rel, options.weight ?? 1.0, options.madeBy ?? "human", at);
    return Number(result.changes) > 0;
  }

  listAutoEdgesFor(nodeId: number): Array<{ src: number; dst: number }> {
    const rows = this.db
      .prepare(
        "SELECT src, dst FROM edges WHERE rel = 'related_auto' AND (src = ? OR dst = ?)",
      )
      .all(nodeId, nodeId) as Row[];
    return rows.map((row) => ({
      src: asNumber(row.src),
      dst: asNumber(row.dst),
    }));
  }

  deleteEdge(src: number, dst: number, rel: string): void {
    this.db
      .prepare("DELETE FROM edges WHERE src = ? AND dst = ? AND rel = ?")
      .run(src, dst, rel);
  }

  listActiveNodeKeywords(): Array<{ id: number; keywords: string }> {
    const rows = this.db
      .prepare(
        "SELECT id, keywords FROM nodes WHERE status = 'active' ORDER BY id",
      )
      .all() as Row[];
    return rows.map((row) => ({
      id: asNumber(row.id),
      keywords: asString(row.keywords),
    }));
  }

  activeKeywordIndex(): Map<string, Set<number>> {
    const key = `${this.nodeRev}|${this.dataVersion()}`;
    if (this.keywordIndexCache?.key === key) {
      return this.keywordIndexCache.index;
    }
    const index = new Map<string, Set<number>>();
    for (const node of this.listActiveNodeKeywords()) {
      for (const term of parseKeywords(node.keywords)) {
        const ids = index.get(term);
        if (ids) ids.add(node.id);
        else index.set(term, new Set([node.id]));
      }
    }
    this.keywordIndexCache = { key, index };
    return index;
  }

  listEdges(id: number): { outgoing: EdgeView[]; incoming: EdgeView[] } {
    const outgoing = (
      this.db
        .prepare(
          `SELECT e.dst AS node_id, n.claim AS claim, e.rel AS rel, e.made_by AS made_by
           FROM edges e JOIN nodes n ON n.id = e.dst
           WHERE e.src = ? ORDER BY e.dst, e.rel`,
        )
        .all(id) as Row[]
    ).map((row) => ({
      nodeId: asNumber(row.node_id),
      claim: asString(row.claim),
      rel: asString(row.rel),
      madeBy: asString(row.made_by),
    }));
    const incoming = (
      this.db
        .prepare(
          `SELECT e.src AS node_id, n.claim AS claim, e.rel AS rel, e.made_by AS made_by
           FROM edges e JOIN nodes n ON n.id = e.src
           WHERE e.dst = ? ORDER BY e.src, e.rel`,
        )
        .all(id) as Row[]
    ).map((row) => ({
      nodeId: asNumber(row.node_id),
      claim: asString(row.claim),
      rel: asString(row.rel),
      madeBy: asString(row.made_by),
    }));
    return { outgoing, incoming };
  }

  listHistory(id: number, limit: number): HistoryView[] {
    const rows = this.db
      .prepare(
        `SELECT id, at, op, before, after FROM history
         WHERE node_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(id, limit) as Row[];
    return rows.map((row) => ({
      id: asNumber(row.id),
      at: asString(row.at),
      op: asString(row.op),
      before: asNullableString(row.before),
      after: asNullableString(row.after),
    }));
  }

  listRedlines(): RedlineView[] {
    const rows = this.db
      .prepare(
        `SELECT r.node_id, n.claim, r.trigger_pattern, r.tools, r.correct_action, r.level,
                r.violations, r.last_violated_at, n.correction_count
         FROM redlines r JOIN nodes n ON n.id = r.node_id
         WHERE n.status = 'active'
         ORDER BY r.node_id`,
      )
      .all() as Row[];
    return rows.map((row) => ({
      nodeId: asNumber(row.node_id),
      claim: asString(row.claim),
      triggerPattern: asString(row.trigger_pattern),
      tools: parseTools(row.tools),
      correctAction: asString(row.correct_action),
      level: parseLevel(row.level),
      violations: asNumber(row.violations),
      lastViolatedAt: asNullableString(row.last_violated_at),
      correctionCount: asNumber(row.correction_count),
    }));
  }

  recordViolation(nodeId: number, at: string): void {
    this.db
      .prepare(
        "UPDATE redlines SET violations = violations + 1, last_violated_at = ? WHERE node_id = ?",
      )
      .run(at, nodeId);
  }

  listAllEdges(): EdgeRow[] {
    const rows = this.db
      .prepare(
        "SELECT src, dst, rel, weight, made_by FROM edges ORDER BY src, dst, rel",
      )
      .all() as Row[];
    return rows.map((row) => ({
      src: asNumber(row.src),
      dst: asNumber(row.dst),
      rel: asString(row.rel),
      weight: asNumber(row.weight),
      madeBy: asString(row.made_by),
    }));
  }

  recordCorrection(nodeId: number, note: string, at: string): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE nodes SET correction_count = correction_count + 1, updated_at = ? WHERE id = ?",
        )
        .run(at, nodeId);
      this.db
        .prepare("INSERT INTO corrections (node_id, at, note) VALUES (?, ?, ?)")
        .run(nodeId, at, note);
      this.recordHistory(nodeId, "corrected", null, note, at);
    });
  }

  setHookOptOut(nodeId: number, at: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM redlines WHERE node_id = ?").run(nodeId);
      this.db
        .prepare(
          "UPDATE nodes SET hook_opt_out = 1, updated_at = ? WHERE id = ?",
        )
        .run(at, nodeId);
      this.recordHistory(nodeId, "hook_none", null, null, at);
    });
  }

  listCorrections(nodeId: number): CorrectionView[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, note FROM corrections WHERE node_id = ? ORDER BY id",
      )
      .all(nodeId) as Row[];
    return rows.map((row) => ({
      id: asNumber(row.id),
      at: asString(row.at),
      note: asString(row.note),
    }));
  }

  archiveProvisional(
    nodeId: number,
    ageDays: number,
    archiveDays: number,
    at: string,
  ): MemoryNode | undefined {
    return this.transaction(() => {
      const before = this.getNode(nodeId);
      if (before?.status !== "active") return undefined;
      const result = this.db
        .prepare(
          "UPDATE nodes SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'active'",
        )
        .run(at, nodeId);
      if (Number(result.changes) === 0) return undefined;
      this.nodeRev += 1;
      this.recordHistory(
        nodeId,
        "provisional_archive",
        null,
        JSON.stringify({
          reason: "provisional expired",
          age_days: ageDays,
          archive_days: archiveDays,
        }),
        at,
      );
      return this.getNode(nodeId);
    });
  }

  arbitrate(
    winnerId: number,
    loserId: number,
    reason: string,
    at: string,
  ): MemoryNode | undefined {
    return this.transaction(() => {
      this.db
        .prepare(
          "UPDATE nodes SET status = 'superseded', updated_at = ? WHERE id = ?",
        )
        .run(at, loserId);
      this.nodeRev += 1;
      this.recordHistory(
        loserId,
        "arbitrate",
        null,
        JSON.stringify({ superseded_by: winnerId, reason }),
        at,
      );
      this.db
        .prepare(
          `INSERT INTO edges (src, dst, rel, created_at) VALUES (?, ?, 'supersedes', ?)
           ON CONFLICT(src, dst, rel) DO NOTHING`,
        )
        .run(winnerId, loserId, at);
      return this.getNode(loserId);
    });
  }

  deleteNode(id: number): boolean {
    const result = this.db.prepare("DELETE FROM nodes WHERE id = ?").run(id);
    const deleted = Number(result.changes) > 0;
    if (deleted) {
      this.vectorRev += 1;
      this.nodeRev += 1;
    }
    return deleted;
  }

  embeddingCoverage(model: string): {
    active: number;
    embedded: number;
    pending: number;
  } {
    const activeRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM nodes WHERE status = 'active'")
      .get() as Row | undefined;
    const embeddedRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM nodes n
         JOIN vectors v ON v.node_id = n.id
         WHERE n.status = 'active'
           AND v.model = ?
           AND v.src_hash = n.base_hash`,
      )
      .get(model) as Row | undefined;
    const active = asNumber(activeRow?.count);
    const embedded = asNumber(embeddedRow?.count);
    return { active, embedded, pending: Math.max(0, active - embedded) };
  }

  recordRecall(input: {
    at: string;
    source: string;
    query: string;
    hits: Array<{ id: number; score?: number; confidence?: number }>;
  }): void {
    const top = input.hits[0];
    const hitIds = JSON.stringify(input.hits.map((hit) => hit.id));
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO recall_log
             (at, source, query, hit_count, top_score, top_confidence, hit_ids)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.at,
          input.source,
          input.query,
          input.hits.length,
          top?.score ?? null,
          top?.confidence ?? null,
          hitIds,
        );
      this.db.exec(
        `DELETE FROM recall_log
         WHERE id <= COALESCE(
           (SELECT id FROM recall_log ORDER BY id DESC LIMIT 1 OFFSET 2000),
           0
         )`,
      );
    });
  }

  markRecallTouched(nodeId: number, at: string): boolean {
    const rows = this.db
      .prepare(
        "SELECT id, hit_ids, touched_node FROM recall_log ORDER BY id DESC",
      )
      .all() as Row[];
    for (const row of rows) {
      let ids: unknown;
      try {
        ids = JSON.parse(asString(row.hit_ids));
      } catch {
        continue;
      }
      if (!Array.isArray(ids) || !ids.includes(nodeId)) continue;
      if (asNumber(row.touched_node) === nodeId) return false;
      this.db
        .prepare(
          "UPDATE recall_log SET touched_node = ?, touched_at = COALESCE(touched_at, ?) WHERE id = ?",
        )
        .run(nodeId, at, asNumber(row.id));
      return true;
    }
    return false;
  }

  recallStats(): RecallStats {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN hit_count > 0 THEN 1 ELSE 0 END), 0) AS with_hits,
           COALESCE(SUM(CASE WHEN touched_node IS NOT NULL THEN 1 ELSE 0 END), 0) AS touched
         FROM recall_log`,
      )
      .get() as Row | undefined;
    return {
      total: asNumber(row?.total),
      withHits: asNumber(row?.with_hits),
      touched: asNumber(row?.touched),
    };
  }

  setVector(
    nodeId: number,
    model: string,
    dim: number,
    vec: Float32Array,
    srcHash: string,
    at: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO vectors (node_id, model, dim, vec, src_hash, embedded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           model = excluded.model,
           dim = excluded.dim,
           vec = excluded.vec,
           src_hash = excluded.src_hash,
           embedded_at = excluded.embedded_at`,
      )
      .run(nodeId, model, dim, floatsToBlob(vec), srcHash, at);
    this.vectorRev += 1;
  }

  private dataVersion(): number {
    const row = this.db.prepare("PRAGMA data_version").get() as Row | undefined;
    return asNumber(row?.data_version);
  }

  listVectors(model: string): StoredVector[] {
    const key = `${model}|${this.vectorRev}|${this.dataVersion()}`;
    if (this.vectorCache?.key === key) return this.vectorCache.vectors;
    const rows = this.db
      .prepare(
        "SELECT node_id, dim, vec FROM vectors WHERE model = ? ORDER BY node_id",
      )
      .all(model) as Row[];
    const vectors: StoredVector[] = [];
    for (const row of rows) {
      const vec = blobToFloats(row.vec);
      const dim = asNumber(row.dim);
      if (vec.length === 0 || (dim > 0 && vec.length !== dim)) continue;
      vectors.push({ nodeId: asNumber(row.node_id), vec });
    }
    this.vectorCache = { key, vectors };
    return vectors;
  }

  pendingEmbeddingNodes(model: string, limit: number): MemoryNode[] {
    const rows = this.db
      .prepare(
        `${NODE_SELECT}
         LEFT JOIN vectors v ON v.node_id = n.id AND v.model = ?
         WHERE n.status = 'active'
           AND (v.node_id IS NULL OR v.src_hash != n.base_hash)
         ORDER BY n.id
         LIMIT ?`,
      )
      .all(model, limit) as Row[];
    return rows.map(mapNode);
  }

  getMeta(key: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as Row | undefined;
    return row ? asString(row.value) : undefined;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  saveHandoff(
    sessionId: string,
    projectKey: string,
    summary: string,
    at: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO handoffs (session_id, project_key, created_at, summary) VALUES (?, ?, ?, ?)",
      )
      .run(sessionId, projectKey, at, summary);
  }

  latestHandoff(projectKey: string): HandoffView | undefined {
    const row = this.db
      .prepare(
        "SELECT session_id, project_key, created_at, summary FROM handoffs WHERE project_key = ? ORDER BY id DESC LIMIT 1",
      )
      .get(projectKey) as Row | undefined;
    if (!row) return undefined;
    return {
      sessionId: asString(row.session_id),
      projectKey: asString(row.project_key),
      createdAt: asString(row.created_at),
      summary: asString(row.summary),
    };
  }
}
