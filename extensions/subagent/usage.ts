/**
 * 子会话用量 → `pi.appendUsage()` 的记录（Functional Core）。
 *
 * 子会话是进程内 AgentSession，它的 token 和花费不在父会话的 messages 里，
 * 所以 `getSessionStats()` 是唯一来源。pi 1.8.0 起用 `pi.appendUsage()`
 * 承接这类"消息带不进来的用量"，footer 的 cost 和 `/session` 才会算上
 * 子代理的开销。
 */

import type { Usage } from "@earendil-works/pi-ai";

/** `AgentSession.getSessionStats()` 里这个模块用到的部分。 */
export type ChildSessionStats = {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
};

export type ChildUsageRecord = {
  kind: "subagent";
  provider: string;
  model: string;
  usage: Usage;
  /** 哪个 agent 的哪次 run，定位用。 */
  note: string;
};

/**
 * 把子会话统计折成一条 usage 记录。没有任何消耗（没跑、纯本地失败）时返回
 * null —— 记一条 0 token 的账只会让 footer 的数字变脏。
 *
 * 子会话按会话合计花费，没有分项，所以整笔落在 `cost.total`。
 */
export function childUsageRecord(input: {
  stats: ChildSessionStats;
  provider: string | undefined;
  model: string | undefined;
  note: string;
}): ChildUsageRecord | null {
  const { tokens, cost } = input.stats;
  if (tokens.total <= 0 && cost <= 0) return null;

  return {
    kind: "subagent",
    provider: input.provider ?? "unknown",
    model: input.model ?? "unknown",
    usage: {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      totalTokens: tokens.total,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: cost,
      },
    },
    note: input.note,
  };
}
