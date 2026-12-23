import { describe, expect, it } from "vitest";
import type { SheetThread } from "./client.js";
import {
  claimIdsFor,
  formatAssignmentMessage,
  freshAssignments,
  isClaimableForPi,
  lastMessageId,
  recordNotified,
} from "./inbox.js";

const NOW = 1_800_000_000_000;

function thread(overrides: Partial<SheetThread> = {}): SheetThread {
  return {
    id: "comment_1",
    body: "fix the button",
    author: "user",
    nodeLabel: "CTA",
    status: { kind: "assigned", agent: "pi" },
    messages: [{ id: "msg_1", author: "user", body: "fix the button" }],
    ...overrides,
  };
}

describe("isClaimableForPi", () => {
  it("accepts threads assigned to pi or any, case-insensitively", () => {
    for (const agent of ["pi", "Pi", "any", "ANY"]) {
      expect(
        isClaimableForPi(thread({ status: { kind: "assigned", agent } }), NOW),
      ).toBe(true);
    }
  });

  it("rejects threads assigned to other agents, open threads and resolved ones", () => {
    expect(
      isClaimableForPi(
        thread({ status: { kind: "assigned", agent: "codex" } }),
        NOW,
      ),
    ).toBe(false);
    expect(isClaimableForPi(thread({ status: { kind: "open" } }), NOW)).toBe(
      false,
    );
    expect(
      isClaimableForPi(thread({ status: { kind: "proposed" } }), NOW),
    ).toBe(false);
    expect(
      isClaimableForPi(
        thread({ resolved: true, status: { kind: "assigned", agent: "pi" } }),
        NOW,
      ),
    ).toBe(false);
    expect(isClaimableForPi(thread({ status: undefined }), NOW)).toBe(false);
  });

  it("accepts expired working leases that belong to pi or have no target", () => {
    expect(
      isClaimableForPi(
        thread({
          status: {
            kind: "working",
            agent: "Pi",
            assignedTo: "pi",
            expires: NOW - 1,
          },
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isClaimableForPi(
        thread({
          status: { kind: "working", agent: "Pi", expires: NOW - 1 },
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isClaimableForPi(
        thread({
          status: {
            kind: "working",
            agent: "Pi",
            assignedTo: "claude",
            expires: NOW - 1,
          },
        }),
        NOW,
      ),
    ).toBe(false);
  });

  it("rejects working leases that have not expired", () => {
    expect(
      isClaimableForPi(
        thread({
          status: {
            kind: "working",
            agent: "Pi",
            assignedTo: "pi",
            expires: NOW + 1000,
          },
        }),
        NOW,
      ),
    ).toBe(false);
  });
});

describe("freshAssignments", () => {
  it("returns claimable threads and suppresses repeats until a new message arrives", () => {
    const seen = new Map<string, string>();
    const first = thread();
    expect(freshAssignments([first], seen, NOW)).toHaveLength(1);

    recordNotified(seen, [first]);
    expect(freshAssignments([first], seen, NOW)).toHaveLength(0);

    const replied = thread({
      messages: [
        { id: "msg_1", author: "user", body: "fix the button" },
        { id: "msg_2", author: "user", body: "also align it left" },
      ],
    });
    expect(freshAssignments([replied], seen, NOW)).toHaveLength(1);
    expect(lastMessageId(replied)).toBe("msg_2");
  });

  it("ignores threads assigned to someone else", () => {
    const seen = new Map<string, string>();
    const other = thread({ status: { kind: "assigned", agent: "claude" } });
    expect(freshAssignments([other], seen, NOW)).toHaveLength(0);
  });
});

describe("claimIdsFor", () => {
  const a = thread({
    id: "comment_a",
    status: { kind: "assigned", agent: "pi", batchId: "review_1" },
  });
  const b = thread({
    id: "comment_b",
    status: { kind: "assigned", agent: "pi", batchId: "review_1" },
  });
  const c = thread({
    id: "comment_c",
    status: { kind: "assigned", agent: "pi", batchId: "review_2" },
  });
  const d = thread({
    id: "comment_d",
    status: { kind: "assigned", agent: "pi" },
  });

  it("includes already-notified batch mates so the claim call passes every batch member", () => {
    expect(claimIdsFor([a], [a, b, c, d])).toEqual(["comment_a", "comment_b"]);
  });

  it("does not pull in other batches and dedupes", () => {
    expect(claimIdsFor([a, d], [a, b, c, d])).toEqual([
      "comment_a",
      "comment_d",
      "comment_b",
    ]);
  });
});

describe("formatAssignmentMessage", () => {
  it("lists the threads and the exact claimComment arguments", () => {
    const message = formatAssignmentMessage({
      designId: "design_1",
      designName: "Collect",
      threads: [
        thread({
          id: "comment_a",
          status: { kind: "assigned", agent: "pi", batchId: "review_1" },
          allowDirectFix: true,
        }),
        thread({
          id: "comment_b",
          body: "second",
          nodeLabel: "Row",
          messages: [
            { id: "m1", author: "user", body: "second" },
            { id: "m2", author: "user", body: "please make it tighter" },
          ],
        }),
      ],
      claimIds: ["comment_a", "comment_b"],
    });

    expect(message).toContain(
      'Sheet assigned 2 review comments to Pi in design "Collect" (design_1).',
    );
    expect(message).toContain(
      '"designId": "design_1", "commentIds": ["comment_a","comment_b"]',
    );
    expect(message).toContain(
      '1. comment_a — node "CTA" — batch review_1 — direct fix allowed',
    );
    expect(message).toContain('"fix the button"');
    expect(message).toContain('2. comment_b — node "Row"');
    expect(message).toContain(
      'latest message from user: "please make it tighter"',
    );
    expect(message).toContain("finishWork");
  });

  it("uses singular wording and omits a duplicate latest-message line for one message", () => {
    const message = formatAssignmentMessage({
      designId: "design_1",
      threads: [thread()],
      claimIds: ["comment_1"],
    });
    expect(message).toContain("assigned 1 review comment to Pi");
    expect(message).not.toContain("latest message from");
    expect(message).toContain("design_1"); // falls back to the id when the name is absent
  });

  it("truncates long text and marks expired working leases", () => {
    const longBody = "x".repeat(400);
    const message = formatAssignmentMessage({
      designId: "design_1",
      threads: [
        thread({
          body: longBody,
          status: {
            kind: "working",
            agent: "Pi",
            assignedTo: "pi",
            expires: NOW - 1,
          },
        }),
      ],
      claimIds: ["comment_1"],
    });
    expect(message).toContain("previous claim expired");
    expect(message).toContain("…");
    expect(message).not.toContain("x".repeat(300));
  });
});
