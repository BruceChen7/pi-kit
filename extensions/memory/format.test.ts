import { describe, expect, it } from "vitest";
import {
  formatMemoryMessage,
  formatMemorySection,
  isAutoArbitrateEnabled,
  isMemoryDisabled,
  isProvisionalAutoArchiveEnabled,
  normalizeClaimText,
  recallQueryOf,
  resolveCheckupHours,
  resolveProvisionalAgedDays,
  resolveProvisionalArchiveDays,
} from "./format.ts";

describe("memory format and env parsing", () => {
  it("treats all documented disable words consistently", () => {
    for (const off of ["0", "off", "false", "no", "OFF", " No "]) {
      expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: off })).toBe(0);
      expect(
        resolveProvisionalArchiveDays({
          PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: off,
        }),
      ).toBe(0);
      expect(
        isProvisionalAutoArchiveEnabled({
          PI_MEMORY_PROVISIONAL_AUTO_ARCHIVE: off,
        }),
      ).toBe(false);
      expect(isAutoArbitrateEnabled({ PI_MEMORY_AUTO_ARBITRATE: off })).toBe(
        false,
      );
    }
    expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: "12" })).toBe(12);
    expect(resolveCheckupHours({ PI_MEMORY_CHECKUP_HOURS: "abc" })).toBe(24);
    expect(
      resolveProvisionalArchiveDays({
        PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: "no",
      }),
    ).toBe(0);
    expect(
      isProvisionalAutoArchiveEnabled({
        PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS: "no",
      }),
    ).toBe(false);
    expect(
      resolveProvisionalAgedDays({
        PI_MEMORY_PROVISIONAL_AGED_DAYS: "3.9",
      }),
    ).toBe(3);
    expect(
      resolveProvisionalAgedDays({ PI_MEMORY_PROVISIONAL_AGED_DAYS: "nope" }),
    ).toBe(7);
    expect(isMemoryDisabled({ PI_MEMORY_DISABLED: "1" })).toBe(true);
    expect(isMemoryDisabled({ PI_MEMORY_DISABLED: "yes" })).toBe(true);
    expect(isMemoryDisabled({})).toBe(false);
  });

  it("formats section and message blocks", () => {
    expect(formatMemorySection()).toContain("memory_hot");
    expect(formatMemoryMessage({})).toBe("");
    expect(formatMemoryMessage({ handoff: "交接" })).toBe(
      "<memory-handoff>\n交接\n</memory-handoff>",
    );
    expect(
      formatMemoryMessage({
        hits: [{ id: 2, claim: "规则", anchors: "docs/a.md" }],
        checkup: "待确认 1",
      }),
    ).toContain("<memory-recall>\nRelevant memory for this prompt:");
    expect(
      formatMemoryMessage({
        hits: [{ id: 2, claim: "规则", anchors: "docs/a.md" }],
        checkup: "待确认 1",
      }),
    ).toContain("(verify: docs/a.md)");
    expect(
      formatMemoryMessage({
        hits: [{ id: 2, claim: "规则", anchors: "docs/a.md" }],
      }),
    ).toContain("call memory_touch for that id");
    expect(formatMemoryMessage({ checkup: "待确认 1" })).toBe(
      "<memory-checkup>\n待确认 1\n</memory-checkup>",
    );
    expect(normalizeClaimText("  a   b \n c ")).toBe("a b c");
  });

  it("strips skill wrappers and comments from recall queries", () => {
    const wrapped =
      '<skill name="retro" location="/repo/.pi/skills/retro/SKILL.md">\nReferences are relative to /repo/.pi/skills/retro.\n\n# Retro\n\n正文\n</skill>\n\n<!-- pi-openui-active-program -->\n帮我回顾今天的对话';
    expect(recallQueryOf(wrapped)).toBe("帮我回顾今天的对话");
    expect(recallQueryOf(wrapped)).toBe("帮我回顾今天的对话");
    expect(recallQueryOf("  ")).toBe("");
    const long = "问".repeat(450);
    expect(Array.from(recallQueryOf(long))).toHaveLength(400);
  });
});
