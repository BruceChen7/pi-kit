import { normalizeClaimText } from "./format.ts";

export type EmbeddingPhase = "idle" | "running" | "queued";

export type FailureEntry = { key: string; claim: string; error: string };
export type DirtyProvisionalEntry = { id: number; claim: string };

export type MemorySessionState = {
  sessionId: string;
  sessionEpoch: number;
  projectKey: string | null;
  handoff: {
    wakeupDone: boolean;
    startup: string | null;
    pending: string | null;
  };
  recall: {
    turnCount: number;
    injected: Array<[number, number]>;
    retrievedIds: number[];
  };
  settle: {
    reminded: boolean;
    failures: FailureEntry[];
    dirtyProvisional: DirtyProvisionalEntry[];
  };
  embedding: EmbeddingPhase;
};

export type ToolOutcomeLike = {
  ok: boolean;
  text?: string;
  data?: Record<string, unknown>;
};

export type UpsertOutcomeParams = {
  id?: number;
  claim?: string;
};

export function initialMemorySessionState(): MemorySessionState {
  return {
    sessionId: "ephemeral",
    sessionEpoch: 0,
    projectKey: null,
    handoff: { wakeupDone: false, startup: null, pending: null },
    recall: { turnCount: 0, injected: [], retrievedIds: [] },
    settle: { reminded: false, failures: [], dirtyProvisional: [] },
    embedding: "idle",
  };
}

export function startSession(
  state: MemorySessionState,
  input: { sessionId: string; projectKey: string | null },
): MemorySessionState {
  return {
    ...state,
    sessionId: input.sessionId,
    sessionEpoch: state.sessionEpoch + 1,
    projectKey: input.projectKey,
    handoff: { wakeupDone: false, startup: null, pending: null },
    recall: { turnCount: 0, injected: [], retrievedIds: [] },
    settle: { reminded: false, failures: [], dirtyProvisional: [] },
  };
}

export function retrievedIdsOf(state: MemorySessionState): number[] {
  return [...state.recall.retrievedIds];
}

export function ensureSessionIdentity(
  state: MemorySessionState,
  sessionId: string,
): MemorySessionState {
  if (state.sessionId !== "ephemeral") return state;
  return { ...state, sessionId };
}

export function handoffStartupLoaded(
  state: MemorySessionState,
  summary: string | null,
  sessionEpoch = state.sessionEpoch,
): MemorySessionState {
  if (sessionEpoch !== state.sessionEpoch || state.handoff.wakeupDone) {
    return state;
  }
  return {
    ...state,
    handoff: { ...state.handoff, startup: summary },
  };
}

export function takePendingHandoff(state: MemorySessionState): {
  state: MemorySessionState;
  handoff: string | undefined;
} {
  const { pending, startup, wakeupDone } = state.handoff;
  if (pending) {
    return {
      state: {
        ...state,
        handoff: { wakeupDone: true, startup, pending: null },
      },
      handoff: pending,
    };
  }
  if (!wakeupDone) {
    return {
      state: { ...state, handoff: { ...state.handoff, wakeupDone: true } },
      handoff: startup ?? undefined,
    };
  }
  return { state, handoff: undefined };
}

export function recordCompactionHandoff(
  state: MemorySessionState,
  summary: string | null,
): MemorySessionState {
  return {
    ...state,
    handoff: {
      ...state.handoff,
      pending: summary && summary !== "" ? summary : null,
    },
  };
}

export function clearPendingHandoff(
  state: MemorySessionState,
): MemorySessionState {
  return { ...state, handoff: { ...state.handoff, pending: null } };
}

export function beginUserTurn(state: MemorySessionState): {
  state: MemorySessionState;
  excludeIds: number[];
} {
  const turnCount = state.recall.turnCount + 1;
  const excludeIds: number[] = [];
  for (const [id, turn] of state.recall.injected) {
    if (turn >= turnCount - 1) excludeIds.push(id);
  }
  return {
    state: {
      ...state,
      recall: {
        turnCount,
        injected: [],
        retrievedIds: [],
      },
      settle: { ...state.settle, reminded: false },
    },
    excludeIds,
  };
}

export function recordRecallHits(
  state: MemorySessionState,
  hits: Array<{ id: number }>,
): MemorySessionState {
  if (hits.length === 0) return state;
  const injected = [...state.recall.injected];
  const retrieved = [...state.recall.retrievedIds];
  for (const hit of hits) {
    injected.push([hit.id, state.recall.turnCount]);
    if (!retrieved.includes(hit.id)) retrieved.push(hit.id);
  }
  return {
    ...state,
    recall: { ...state.recall, injected, retrievedIds: retrieved },
  };
}

function objectIds(items: unknown): number[] {
  if (!Array.isArray(items)) return [];
  const ids: number[] = [];
  for (const item of items) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { id?: unknown }).id === "number"
    ) {
      ids.push((item as { id: number }).id);
    }
  }
  return ids;
}

export function recordRetrievedOutcome(
  state: MemorySessionState,
  data: Record<string, unknown> | undefined,
): MemorySessionState {
  if (!data) return state;
  const found: number[] = [];
  if (data.tool === "memory_section" && typeof data.id === "number") {
    found.push(data.id);
  }
  found.push(...objectIds(data.hits), ...objectIds(data.nodes));
  if (found.length === 0) return state;
  const retrieved = [...state.recall.retrievedIds];
  for (const id of found) {
    if (!retrieved.includes(id)) retrieved.push(id);
  }
  return {
    ...state,
    recall: { ...state.recall, retrievedIds: retrieved },
  };
}

function upsertEntry<T>(
  items: T[],
  matches: (item: T) => boolean,
  entry: T,
): T[] {
  const index = items.findIndex(matches);
  if (index < 0) return [...items, entry];
  return items.map((item, current) => (current === index ? entry : item));
}

export function recordUpsertResult(
  state: MemorySessionState,
  params: UpsertOutcomeParams,
  outcome: ToolOutcomeLike,
): MemorySessionState {
  const key =
    params.id !== undefined
      ? `id:${params.id}`
      : `claim:${normalizeClaimText(String(params.claim ?? ""))}`;
  if (!outcome.ok) {
    const entry: FailureEntry = {
      key,
      claim: String(params.claim ?? `#${params.id ?? "?"}`),
      error: String(outcome.data?.error ?? outcome.text ?? ""),
    };
    return {
      ...state,
      settle: {
        ...state.settle,
        failures: upsertEntry(
          state.settle.failures,
          (item) => item.key === key,
          entry,
        ),
      },
    };
  }
  const failures = state.settle.failures.filter((item) => item.key !== key);
  const data = outcome.data ?? {};
  const id = typeof data.id === "number" ? data.id : params.id;
  let dirtyProvisional = state.settle.dirtyProvisional;
  if (typeof id === "number") {
    if (data.provisional === 2) {
      const entry: DirtyProvisionalEntry = {
        id,
        claim:
          typeof data.claim === "string"
            ? data.claim
            : String(params.claim ?? `#${id}`),
      };
      dirtyProvisional = upsertEntry(
        dirtyProvisional,
        (item) => item.id === id,
        entry,
      );
    } else {
      dirtyProvisional = dirtyProvisional.filter((item) => item.id !== id);
    }
  }
  return {
    ...state,
    settle: { ...state.settle, failures, dirtyProvisional },
  };
}

export function takeSettleReminder(state: MemorySessionState): {
  state: MemorySessionState;
  lines: string[];
} {
  if (state.settle.reminded) return { state, lines: [] };
  const lines: string[] = [];
  if (state.settle.failures.length > 0) {
    lines.push("补提：以下记忆写入未成功，请重试 memory_upsert 或向用户说明:");
    for (const item of state.settle.failures) {
      lines.push(`- ${item.claim} — ${item.error}`);
    }
  }
  if (state.settle.dirtyProvisional.length > 0) {
    lines.push(
      "未决态：以下 provisional=2 记忆已写入但尚未定稿，确认后用 memory_section + memory_upsert(base_hash, provisional=0):",
    );
    for (const item of state.settle.dirtyProvisional) {
      lines.push(`- #${item.id} ${item.claim}`);
    }
  }
  if (lines.length === 0) return { state, lines };
  return {
    state: {
      ...state,
      settle: { reminded: true, failures: [], dirtyProvisional: [] },
    },
    lines,
  };
}

export function requestEmbedding(state: MemorySessionState): {
  state: MemorySessionState;
  start: boolean;
} {
  if (state.embedding === "idle") {
    return { state: { ...state, embedding: "running" }, start: true };
  }
  if (state.embedding === "running") {
    return { state: { ...state, embedding: "queued" }, start: false };
  }
  return { state, start: false };
}

export function finishEmbeddingCycle(state: MemorySessionState): {
  state: MemorySessionState;
  again: boolean;
} {
  if (state.embedding === "queued") {
    return { state: { ...state, embedding: "running" }, again: true };
  }
  return { state: { ...state, embedding: "idle" }, again: false };
}

export function failEmbedding(state: MemorySessionState): {
  state: MemorySessionState;
  retry: boolean;
} {
  if (state.embedding === "queued") {
    return { state: { ...state, embedding: "running" }, retry: true };
  }
  return { state: { ...state, embedding: "idle" }, retry: false };
}

export function shutdownSession(state: MemorySessionState): MemorySessionState {
  return {
    ...state,
    handoff: { ...state.handoff, pending: null },
    settle: { reminded: false, failures: [], dirtyProvisional: [] },
  };
}
