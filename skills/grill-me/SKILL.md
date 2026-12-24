---
name: grill-me
description: >-
  Use when the user wants to be grilled on a plan, design, feature idea, implementation
  approach, or trade-off; when they say "grill me", "stress-test this", "challenge this
  plan", or ask for relentless one-question-at-a-time interrogation. Match the Pi planning
  flow: inspect code/docs before asking, keep pure grilling lightweight, and use
  .pi/plans/<repo> spec/plan review gates before file edits or implementation.
---

# Grill Me

## Purpose

Relentlessly interview the user about a plan or design until there is shared understanding.
Walk the decision tree one branch at a time, resolve dependencies between decisions, and
challenge fuzzy assumptions before implementation.

Default to Chinese for questions, recommendations, summaries, specs, and plans unless the
user explicitly asks for another language.

## Hard Rules

- Work in **rounds**: ask the whole **frontier** — every question whose prerequisites are already settled — in one numbered round, each with your recommended answer, then wait for the user's answers. Recompute the frontier from the answers and ask the next round.
- For each question, include your recommended answer and why.
- Word each question so that "yes" accepts your recommended answer — agreeing must never mean answering "no".
- Finding facts is your job, never the user's: if a question can be answered by exploring this repo's code, docs, plans, or history, investigate instead of asking. When that lookup is big enough to flood this session, dispatch a `subagent` (`agent: "explore"`, fresh context, `background: true`) with a self-contained `task` and collect it with `wait`; don't block on it — only the questions downstream of that fact wait for the report, the rest of the frontier goes out now.
- The grilling is done when the frontier is empty: every branch of the design tree visited, every fact looked up, nothing left silently assumed.
- Challenge contradictions, overloaded terms, unclear success criteria, and hidden trade-offs.
- Do not implement from this skill directly.
- Pure grilling sessions are lightweight: if no repo files, specs, plans, or code will change,
  no plan file is required.
- The moment the conversation will create or modify repo files, specs, plans, domain docs, or
  implementation, enter the Pi planning/review flow.
- If grilling resolves domain vocabulary, relationships, avoided aliases, ambiguities, or an
  ADR-worthy trade-off, switch to or follow `grill-with-docs` immediately so glossary / ADR
  updates happen inline rather than being buried in the final summary.

## Pi Repo Flow

Use this flow in every repo:

1. **Pure grilling**
   - Inspect relevant files when they can answer a question.
   - End with a concise summary of resolved decisions, open questions, and recommended next step.

2. **Design handoff**
   - When the grilling session resolves into a design, write the spec to:
     `.pi/plans/<repo>/specs/YYYY-MM-DD-<topic>-design.md`
   - Use the repo's required plan/spec conventions and wait for review before relying on it.

3. **Implementation handoff**
   - Before implementation or process-changing edits, write/update:
     `.pi/plans/<repo>/plan/YYYY-MM-DD-<slug>.md`
   - Include `## Context`, `## Steps`, `## Verification`, and `## Review`.
   - Use Chinese checkbox steps.
   - If logic, state, data model, control flow, or process flow changes, include before/after
     diagrams that distinguish data changes from logic changes and mark added/removed/modified
     parts.
   - Submit the artifact for Plannotator review and address feedback before implementation.

4. **Domain-doc escalation**
   - If the grilling uncovers domain terms, ADR-worthy decisions, or context documentation needs,
     follow `grill-with-docs` for `.pi/contexts/**` and ADR handling.

## Question Format

```text
❓ **Q1** — **<问题标题>**：<问题正文，可能是多段，包括多个选项>

➡️ <我的推荐答案，附理由>
```

The user answers by number; each round ends when every frontier question has been answered.

## Grilling Checklist

Walk down the design tree in this order, skipping items already answered by repo inspection:

- goal, user, and success criteria
- current repo behavior and affected modules
- data, state, lifecycle, and ownership
- control flow and integration boundaries
- failure modes, edge cases, and rollback
- testing and verification surface
- explicit non-goals
- migration, compatibility, and rollout
- whether the decision deserves a spec, plan, context update, or ADR

## Relationship to `grill-with-docs`

Use `grill-me` as the lightweight entry point for direct plan interrogation. Escalate to or
follow `grill-with-docs` when the session needs durable domain language, context maps, ADRs,
or heavier documentation maintenance.

## Attribution

Adapted from the `grill-me` skill in https://github.com/mattpocock/skills (v1.3.2+) under the MIT License. Pi 适配：把上游 `grilling` 的访谈内容合进本 skill，不做成薄 wrapper，因为 Pi 模板正文里的 `/skill:` 不会二次展开。
