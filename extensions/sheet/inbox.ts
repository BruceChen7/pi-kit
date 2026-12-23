import type { SheetThread } from "./client.js";

export type SeenAssignments = Map<string, string>;

export type AssignmentMessageInput = {
  designId: string;
  designName?: string;
  threads: SheetThread[];
  claimIds: string[];
};

function isPiTarget(agent: string | undefined): boolean {
  if (typeof agent !== "string") return false;
  const normalized = agent.trim().toLowerCase();
  return normalized === "pi" || normalized === "any";
}

export function lastMessageId(thread: SheetThread): string {
  const messages = thread.messages ?? [];
  const last = messages[messages.length - 1];
  return last && typeof last.id === "string" ? last.id : "";
}

export function isClaimableForPi(thread: SheetThread, nowMs: number): boolean {
  if (thread.resolved === true) return false;
  const status = thread.status;
  if (!status) return false;

  if (status.kind === "assigned") {
    return isPiTarget(status.agent);
  }

  if (status.kind === "working") {
    if (typeof status.expires === "number" && status.expires > nowMs) {
      return false;
    }
    return status.assignedTo === undefined || isPiTarget(status.assignedTo);
  }

  return false;
}

export function freshAssignments(
  threads: SheetThread[],
  seen: SeenAssignments,
  nowMs: number,
): SheetThread[] {
  return threads.filter((thread) => {
    if (!isClaimableForPi(thread, nowMs)) return false;
    return seen.get(thread.id) !== lastMessageId(thread);
  });
}

export function recordNotified(
  seen: SeenAssignments,
  threads: SheetThread[],
): void {
  for (const thread of threads) {
    seen.set(thread.id, lastMessageId(thread));
  }
}

export function claimIdsFor(
  fresh: SheetThread[],
  claimable: SheetThread[],
): string[] {
  const batches = new Set(
    fresh
      .map((thread) => thread.status?.batchId)
      .filter((id): id is string => typeof id === "string" && id !== ""),
  );
  const ids = new Set(fresh.map((thread) => thread.id));
  for (const thread of claimable) {
    const batch = thread.status?.batchId;
    if (typeof batch === "string" && batches.has(batch)) {
      ids.add(thread.id);
    }
  }
  return [...ids];
}

function truncate(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  if (chars.length <= max) return clean;
  return `${chars.slice(0, max - 1).join("")}…`;
}

export function formatAssignmentMessage(input: AssignmentMessageInput): string {
  const { designId, threads, claimIds } = input;
  const designName = input.designName?.trim() || designId;
  const count = threads.length;
  const lines: string[] = [
    `Sheet assigned ${count} review comment${count === 1 ? "" : "s"} to Pi in design "${designName}" (${designId}).`,
    "",
    `Claim before working: call the sheet MCP tool claimComment with {"designId": ${JSON.stringify(designId)}, "commentIds": ${JSON.stringify(claimIds)}}. Every ID that shares a batchId must be claimed in the same call; the IDs above already include claimable batch mates. If claimComment reports that another session already owns a thread, stop and do not edit it.`,
    "Then call getCommentContext for each thread, load the sheet-design-guide skill, and follow its review-comments workflow (proposeFix on a draft branch, or a direct Main fix plus resolveComment when allowDirectFix is true). End with finishWork.",
    "",
    "Threads:",
  ];

  threads.forEach((thread, index) => {
    const parts = [`${index + 1}. ${thread.id}`];
    if (thread.nodeLabel) {
      parts.push(`node "${truncate(thread.nodeLabel, 80)}"`);
    }
    const status = thread.status;
    if (status?.batchId) parts.push(`batch ${status.batchId}`);
    if (status?.kind === "working") parts.push("previous claim expired");
    if (thread.allowDirectFix === true) parts.push("direct fix allowed");
    lines.push(parts.join(" — "));

    if (thread.body) {
      lines.push(`   "${truncate(thread.body, 240)}"`);
    }
    const messages = thread.messages ?? [];
    const latest = messages[messages.length - 1];
    if (messages.length > 1 && latest?.body) {
      lines.push(
        `   latest message from ${latest.author ?? "unknown"}: "${truncate(latest.body, 240)}"`,
      );
    }
  });

  return lines.join("\n");
}
