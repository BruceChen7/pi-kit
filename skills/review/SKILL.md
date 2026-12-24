---
name: review
description: >
  Review changes since a fixed point along two axes — Standards (does the diff follow this
  repo's documented standards?) and Spec (does the diff implement the originating plan, issue,
  or user request?). Runs both axes as parallel read-only subagents and reports them side by
  side. Use when the user wants to review a branch, PR, work-in-progress changes, or asks to
  "review since X".
---

# Plan Code Review

Run a Pi-native two-axis review of the changes since a fixed point.

Each axis runs as its own `subagent` (`agent: "reviewer"`, read-only, fresh context) so the two
don't pollute each other's context, and this session aggregates the reports they return.

This skill reports findings; it does **not** auto-fix code.

Default to Chinese unless the user explicitly asks for another language.

## Axes

- **Standards** — does the diff follow documented project standards, architecture decisions,
  domain language, style expectations, and Pi workflow rules? Only report issues that violate a
  documented standard or clearly contradict established repo patterns. Cite the source.
- **Spec** — does the diff faithfully implement the originating issue, plan, spec, or user
  request? Report missing requirements, partial requirements, scope creep, and behavior that
  appears implemented but wrong.

Keep the axes separate. Do not merge, average, or rerank the two reports. A change can pass
Standards while failing Spec, or pass Spec while failing Standards.

## Process

### 1. Pin the fixed point

Use exactly the fixed point the user supplied: branch, commit, tag, `main`, `HEAD~5`, or similar.
If they did not specify one, ask:

```text
Review against what — a branch, commit, tag, or main?
```

Do not proceed until the fixed point is clear.

Capture these commands for the review:

```bash
git diff --no-ext-diff --merge-base <fixed-point>
git ls-files --others --exclude-standard
git log <fixed-point>..HEAD --oneline
```

The diff covers everything since the fixed point, uncommitted changes included, plus the
untracked files listed by `git ls-files`. `--merge-base` compares against the merge base, not
merely the current branch tip. Always include `--no-ext-diff`. Do not silently change the user's
fixed point.

Confirm the fixed point resolves (`git rev-parse <fixed-point>`) and the diff (or untracked file
list) is non-empty before dispatching subagents. A bad ref or an empty diff must fail here, not
inside two children.

### 2. Identify the spec source

Look for the originating requirements in this order:

1. A path supplied by the user.
2. Issue or PR references in commit messages.
3. `.pi/plans/<repo>/specs/**` files matching the branch, feature, or changed area.
4. `.pi/plans/<repo>/plan/**` files matching the branch, feature, or changed area.
5. `docs/`, `specs/`, `.scratch/`, or `TODOS.md` if the repo uses them.
6. If nothing is found, ask the user where the spec is. If there is no spec, report
   `no spec available` under the Spec axis. Do not invent implied requirements from the diff;
   only use observable user intent if it exists in the conversation.

### 3. Identify standards sources

Collect documented standards and conventions before reading the diff deeply. Common sources:

- `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `README.md`
- `.pi/contexts/GLOSSARY.md`, `.pi/contexts/GLOSSARY-MAP.md`, and
  `.pi/contexts/<context-id>/GLOSSARY.md`
- `.pi/contexts/**/adr/*.md`
- `.pi/plans/**` when it contains accepted process constraints
- `STYLE.md`, `STANDARDS.md`, `STYLEGUIDE.md`, or similar docs
- `.editorconfig`, `biome.json`, `eslint.config.*`, `prettier.config.*`, `tsconfig.json`

For machine-enforced standards, note the source but do not duplicate what tooling already checks
unless the diff obviously bypasses or contradicts it.

When `CODING_STANDARDS.md` or `CONTRIBUTING.md` exists, it must be on the list and passed to the
Standards task.

#### Smell baseline

On top of whatever the repo documents, the Standards axis always carries the **smell baseline**
below — a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo
documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something
  the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"),
  never a hard violation — and, like any standard here, skip anything tooling already enforces.

Each smell reads *what it is* → *how to fix*; match it against the diff:

- **Mysterious Name** — a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code** — the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy** — a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps** — the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession** — a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches** — the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery** — one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change** — one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality** — abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains** — long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man** — a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest** — a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.
- **Hidden State Machine** — mode or phase behaviour carried by scattered booleans, flags, or ad hoc conditionals instead of one named state with deliberate transitions. → make it explicit: named states, an explicit transition table, and English labels for every state and transition.

### 4. Read the diff and related files

Read the full diff first. Then read related files outside the diff only when needed to verify:

- existing module boundaries and public interfaces
- state transitions and data flow
- domain terminology
- tests that define expected behavior
- nearby patterns the diff claims to follow

### 5. Dispatch both axes

Issue both `subagent` calls in the same round, `agent: "reviewer"`, `background: true` (the
default), and **do not wait by default**: report the diff entry point and that the review is
running, then continue with other work or end the turn. Findings arrive as the children finish.

Only `wait` when the user asked for the verdict in this turn: first `wait` uses `timeoutMs: 180000`.
If it returns partial progress, report what you have and wait at most once more. Never start a third
wait — a child that produced nothing in 6 minutes will not finish this session.

The findings come back as a `subagent:result` message that triggers a new turn in this session
(`triggerTurn: true`): triage them (`references/review-comment-triage.md`), dispatch a fresh
`general` child to fix, re-run the repo's verification, then report. A background run dies with
the pi process — if the user is about to leave or shut down, do not dispatch; leave
`/skill:review --since <base>` as the next command instead.

Each `task` must stand alone: a child cannot see this conversation, and the `reviewer` whitelist
(`read`, `grep`, `find`, `ls`) has no `bash`, so neither child can run `git diff` itself.

**Standards task** carries:

- the diff text and the contents of the untracked files (the child cannot run git, so pass the
output, not the command), plus the `git log --oneline` output;
- the standards-source paths found in step 3;
- the smell baseline from step 3;
- the brief: report, per file or hunk, every place the diff violates a documented standard (cite
the standard) and any baseline smell you spot (name it, quote the hunk). Distinguish hard
violations from judgement calls: a documented standard can be hard, a baseline smell never is,
and the repo overrides the baseline. Skip anything tooling enforces.

**Spec task** carries:

- the diff text, the contents of the untracked files, and the `git log --oneline` output;
- the path to the spec, or its fetched contents;
- the brief: report requirements the spec asked for that are missing or partial, behaviour in the
diff that wasn't asked for, and requirements that look implemented but wrong. Quote the spec line
for each finding.

For a large diff, narrow it before dispatching (`-- <paths>` or `-U1`) instead of passing only a
list of changed files: without the diff the child cannot tell which lines are new.

If the spec is missing, skip the Spec subagent and note it in the report.

### 6. Report separately

Present the two reports you collected under the two headings, verbatim or lightly cleaned. Do not
merge, average, or rerank them.

Use this final format:

```md
## Standards

- [severity] file/path:line — finding. Cite the documented standard.

## Spec

- [severity] file/path:line — finding. Quote or cite the requirement.

## Summary

Standards: <count> findings, worst: <one line or none>. Spec: <count> findings, worst: <one line or none>.
```

Worst is per axis on purpose: picking one winner across axes is the reranking the separation exists
to prevent.

Severity values:

- `blocking` — likely wrong behavior, broken workflow, or hard standards violation
- `non-blocking` — should be fixed, but does not prevent landing
- `question` — needs user or product judgment

If an axis has no findings, say so explicitly. If the Spec axis has no source, do not invent
requirements; state `no spec available` and only review against observable intent if the user
provided one in conversation.

## Attribution

Adapted from the `code-review` skill in https://github.com/mattpocock/skills (v1.3.2+) under the MIT License. Pi 适配：只读 `reviewer` subagent 后台并发、`.pi/plans/**` spec 来源、Plannotator 评审门。
