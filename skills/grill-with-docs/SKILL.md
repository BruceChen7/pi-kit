---
name: grill-with-docs
description: Use when the user wants to stress-test a plan, feature idea, or technical design against an existing codebase, domain language, GLOSSARY.md, ADRs, or Pi planning workflow before implementation.
---

# Grill With Docs

## Purpose

Run a rigorous plan-grilling session grounded in the repository's code, domain language, and documented decisions. The goal is shared understanding before implementation, plus lightweight documentation updates as terms and decisions crystallise.

Default to Chinese for questions, specs, plans, and summaries unless the user explicitly asks for another language.

## Hard Rules

- Work in **rounds**: ask the whole **frontier** — every question whose prerequisites are already settled — in one numbered round, each with your recommended answer, then wait for the user's answers. Recompute the frontier from the answers and ask the next round.
- For each question, include your recommended answer and why.
- Word each question so that "yes" accepts your recommended answer — agreeing must never mean answering "no".
- Finding facts is your job, never the user's: if a question can be answered by exploring files, code, docs, or git history, investigate instead of asking the user.
- The grilling is done when the frontier is empty: every branch of the design tree visited, every fact looked up, nothing left silently assumed.
- Challenge fuzzy terms, overloaded terms, and contradictions with existing code or docs immediately.
- Treat glossary and ADR inline updates as core behavior — run `/domain-modeling` when domain terms or ADR-worthy decisions crystallise.
- Do not start implementation from this skill. End by producing reviewed planning artifacts when the user wants to proceed.
- Keep pure interview sessions lightweight: if there are no file edits, code changes, or architectural commitments, the `AGENTS.md` skill-only exception applies and no plan file is required.
- Store domain docs under `.pi/contexts/`; do not create `GLOSSARY.md` or ADR files in application source directories.
- Treat `.pi/contexts/**/GLOSSARY.md` as a domain glossary only, not a wiki, spec,
  implementation plan, scratchpad, rollout note, file-path design, temporary note, or repository
  for technical decisions.
- The moment you will edit repository files (`.pi/contexts/**`, specs, plans, or code), enter the Pi plan workflow.

## Pi Workflow Integration

1. **Pure grilling only**
   - No plan file is required if the user only wants questions and discussion.
   - Still inspect the repo when needed.

2. **Documentation or implementation preparation**
   - Before editing repo docs or preparing implementation, write a plan file:
     `.pi/plans/<repo>/plan/YYYY-MM-DD-<slug>.md`
   - The plan must use the structure required by `AGENTS.md`:
     - `## Context`
     - `## Steps`
     - `## Verification`
     - `## Review`

3. **Design/spec handoff**
   - When the grilling session resolves into a design, write the spec to:
     `.pi/plans/<repo>/specs/YYYY-MM-DD-<topic>-design.md`

4. **Implementation plan handoff**
   - If the user approves the spec and wants implementation, write/update:
     `.pi/plans/<repo>/plan/YYYY-MM-DD-<slug>.md`
   - Keep steps outcome-oriented and verifiable.
   - Wait for plan review feedback before implementation.


## Process

### 1. Establish context

- Read project instructions (`AGENTS.md`, `CLAUDE.md`, or equivalent).
- Check for domain docs under `.pi/contexts/`:
  - `.pi/contexts/GLOSSARY.md`
  - `.pi/contexts/GLOSSARY-MAP.md`
  - `.pi/contexts/<context-id>/GLOSSARY.md`
  - `.pi/contexts/adr/` or `.pi/contexts/<context-id>/adr/`
- Inspect the relevant code paths before asking questions when code can answer the question.
- If `.pi/contexts/GLOSSARY-MAP.md` exists, use it to locate the relevant bounded context. If unclear, ask which context the plan belongs to.

### 2. Grill the plan

Walk the design tree in rounds, asking the whole frontier at once:

- clarify the user goal and success criteria
- identify actors, data, state transitions, and integration boundaries
- test edge cases with concrete scenarios
- ask what is explicitly out of scope
- compare the user's language with existing glossary terms
- compare the stated behavior with current code behavior
- surface contradictions directly and ask which source should win

Use `/domain-modeling` (via its `GLOSSARY-FORMAT.md` and `ADR-FORMAT.md`) to keep the domain model current as you go — update `.pi/contexts/**/GLOSSARY.md` when terms sharpen, and offer ADRs for hard-to-reverse decisions.

Question format (whole frontier per round, answered by number):

```text
❓ **Q1** — **<问题标题>**：<问题正文，可能是多段，包括多个选项>

➡️ <我的推荐答案，附理由>
```

Facts the environment can answer are dispatched to a sub-agent so research never blocks the round; only questions downstream of a running exploration wait for it.

### 3. Update domain language inline

When a term or relationship is resolved, update the appropriate `.pi/contexts/**/GLOSSARY.md` immediately via `/domain-modeling`. Do not batch resolved terminology until the end.

Create `.pi/contexts/GLOSSARY.md` or `.pi/contexts/<context-id>/GLOSSARY.md` lazily only when there is a real resolved term to record. Put implementation decisions in `.pi/plans/**` or ADRs, not in `GLOSSARY.md`.

### 4. Offer ADRs sparingly

Offer an ADR only when all three are true (see `/domain-modeling` for the full guidance):

1. **Hard to reverse** — changing later is meaningfully costly.
2. **Surprising without context** — future readers would wonder why.
3. **Real trade-off** — there were genuine alternatives.

ADRs live in the selected `.pi/contexts/**/adr/` directory and use sequential numbering like `0001-short-slug.md`. Use `.pi/contexts/adr/` for single-context or cross-context decisions; use `.pi/contexts/<context-id>/adr/` next to the relevant `.pi` `GLOSSARY.md` for context-specific decisions. Create the directory lazily only when the first ADR is needed.

### 5. Produce the handoff artifact

When the user says the grilling is complete, summarize the resolved design and ask whether to create a spec.

The spec should include:

- problem and desired outcome
- domain terms resolved or changed
- affected modules / boundaries
- proposed architecture and data flow
- edge cases and out-of-scope items
- ADRs proposed or created
- verification strategy
- open questions, if any

Write it to `.pi/plans/<repo>/specs/YYYY-MM-DD-<topic>-design.md`

## Dependency Files

This skill depends on the `/domain-modeling` skill for:

- `GLOSSARY-FORMAT.md` — domain glossary structure and rules
- `ADR-FORMAT.md` — ADR template and offering guidance

Read those files from `/domain-modeling` before creating or editing `.pi/contexts/**/GLOSSARY.md` or ADR files.

## Attribution

Adapted from the `grill-with-docs` skill in https://github.com/mattpocock/skills (v1.3.2+) under the MIT License. Pi 适配：把上游 `grilling` 的访谈内容合进本 skill，并接 Pi 的 spec 与 ADR 落点。
