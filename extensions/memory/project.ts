import fs from "node:fs";
import path from "node:path";
import { type GitRunner, runGit } from "../shared/git.ts";
import { parseMainWorktree } from "./core.ts";

function canonicalProjectPath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

export function resolveProjectKey(cwd: string, run?: GitRunner): string {
  const runner: GitRunner = run ?? ((args) => runGit(cwd, args));
  const listed = runner(["worktree", "list", "--porcelain"]);
  if (listed.exitCode === 0) {
    const mainWorktree = parseMainWorktree(listed.stdout);
    if (mainWorktree) return canonicalProjectPath(mainWorktree);
  }
  return canonicalProjectPath(cwd);
}
