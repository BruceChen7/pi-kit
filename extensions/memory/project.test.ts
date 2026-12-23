import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveProjectKey } from "./project.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

describe("resolveProjectKey", () => {
  it("uses the main worktree reported by git worktree list", () => {
    const key = resolveProjectKey("/any/sub/dir", (args) => {
      expect(args).toEqual(["worktree", "list", "--porcelain"]);
      return {
        exitCode: 0,
        stdout:
          "worktree /Users/me/work/pi-kit\nHEAD abc\nbranch refs/heads/master\n\nworktree /Users/me/work/pi-kit-worktrees/memory\nHEAD def\nbranch refs/heads/feature\n",
        stderr: "",
      };
    });
    expect(key).toBe(path.resolve("/Users/me/work/pi-kit"));
  });

  it("falls back to the canonical cwd outside git", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-nogit-"));
    try {
      const key = resolveProjectKey(dir, () => ({
        exitCode: 128,
        stdout: "",
        stderr: "fatal: not a git repository",
      }));
      expect(key).toBe(fs.realpathSync.native(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps linked worktrees and subdirectories to the main worktree", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-worktree-"));
    try {
      const main = path.join(base, "repo");
      const linked = path.join(base, "repo-feature");
      fs.mkdirSync(main);
      git(main, ["init", "-b", "master"]);
      git(main, ["config", "user.email", "test@example.com"]);
      git(main, ["config", "user.name", "Test"]);
      fs.writeFileSync(path.join(main, "README.md"), "hi\n");
      git(main, ["add", "."]);
      git(main, ["commit", "-m", "init"]);
      git(main, ["worktree", "add", "-b", "feature", linked]);

      const mainKey = fs.realpathSync.native(main);
      expect(resolveProjectKey(main)).toBe(mainKey);
      expect(resolveProjectKey(linked)).toBe(mainKey);

      const nested = path.join(linked, "src", "deep");
      fs.mkdirSync(nested, { recursive: true });
      expect(resolveProjectKey(nested)).toBe(mainKey);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
