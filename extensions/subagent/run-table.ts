import type {
  AgentSession,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { SubagentRun, SubagentState } from "./core.ts";

export type SendMessageSink = (
  message: Parameters<ExtensionAPI["sendMessage"]>[0],
  options?: Parameters<ExtensionAPI["sendMessage"]>[1],
) => void;

export type LaunchContext = {
  cwd: string;
  parentModel?: ExtensionToolContext["model"];
  parentThinking?: ExtensionToolContext["thinkingLevel"];
  modelRegistry?: ExtensionToolContext["modelRegistry"];
  rootSessionId?: string;
};

export type RunRecord = {
  run: SubagentRun;
  session?: AgentSession;
  launchContext?: LaunchContext;
  deliverySink?: SendMessageSink;
  childSender?: SendMessageSink;
  liveUpdate?: AgentToolUpdateCallback;
  inflight: boolean;
  delivered: boolean;
  awaited: boolean;
  injected: boolean;
};

export type RunTable = {
  run(runId: string): SubagentRun | undefined;
  record(runId: string): RunRecord | undefined;
  records(): readonly RunRecord[];
  runs(): SubagentRun[];
  state(): SubagentState;
  apply(next: SubagentState): void;
  reset(runs: readonly SubagentRun[]): void;
  clearResources(runId: string): void;
};

const freshRecord = (run: SubagentRun): RunRecord => ({
  run,
  inflight: false,
  delivered: false,
  awaited: false,
  injected: false,
});

export function createRunTable(initial: readonly SubagentRun[] = []): RunTable {
  let records = new Map<string, RunRecord>(
    initial.map((run) => [run.runId, freshRecord(run)]),
  );

  const api: RunTable = {
    run: (runId) => records.get(runId)?.run,
    record: (runId) => records.get(runId),
    records: () => [...records.values()],
    runs: () => [...records.values()].map((record) => record.run),
    state: () => ({ runs: api.runs() }),
    apply(next) {
      const incoming = new Map(next.runs.map((run) => [run.runId, run]));
      for (const [runId, record] of records) {
        const run = incoming.get(runId);
        if (run === undefined) {
          records.delete(runId);
          continue;
        }
        record.run = run;
        incoming.delete(runId);
      }
      for (const run of incoming.values()) {
        records.set(run.runId, freshRecord(run));
      }
    },
    reset(runs) {
      records = new Map(runs.map((run) => [run.runId, freshRecord(run)]));
    },
    clearResources(runId) {
      const record = records.get(runId);
      if (record === undefined) return;
      record.session = undefined;
      record.launchContext = undefined;
      record.deliverySink = undefined;
      record.childSender = undefined;
      record.liveUpdate = undefined;
    },
  };
  return api;
}
