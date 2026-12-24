# GLOSSARY.md Format

## Structure

```md
# {Context Name}

{One or two sentence description of what this context is and why it exists.}

## Language

**Order**:
{A one or two sentence description of the term}
_Avoid_: Purchase, transaction

**Invoice**:
A request for payment for an **Order**, sent to its **Customer** after delivery.
_Avoid_: Bill, payment request

**Customer**:
A person or organization that places an **Order**.
_Avoid_: Client, buyer, account

<!-- GLOSSARY.md is a glossary only. Do not turn it into a PRD, wiki, spec, or implementation
     note. -->
```

## Rules

- **Be opinionated.** When multiple words exist for the same concept, pick the best one and list the others under `_Avoid_`.
- **Keep definitions tight.** One or two sentences max. Define what it IS, not what it does.
- **Bold other glossary terms inside a definition.** When a definition mentions another term, write it as `**Order**`, and let the sentence around it say how the two relate.
- **Only include terms specific to this project's context.** General programming concepts (timeouts, error types, utility patterns) don't belong even if the project uses them extensively. Before adding a term, ask: is this a concept unique to this context, or a general programming concept? Only the former belongs.
- **Group terms under subheadings** when natural clusters emerge. If all terms belong to a single cohesive area, a flat list is fine.

## Pi: Single vs multi-context repos

Domain context is stored under `.pi/contexts/` to avoid polluting the application repository.

**Single context (most repos):** One `.pi/contexts/GLOSSARY.md`.

**Multiple contexts:** A `.pi/contexts/GLOSSARY-MAP.md` lists the contexts, where their `.pi` context docs live, and how they relate to each other. Links in the map are relative to `.pi/contexts/GLOSSARY-MAP.md`:

```md
# Glossary Map

## Contexts

- [Ordering](./ordering/GLOSSARY.md) — receives and tracks customer orders
- [Billing](./billing/GLOSSARY.md) — generates invoices and processes payments
- [Fulfillment](./fulfillment/GLOSSARY.md) — manages warehouse picking and shipping

## Relationships

- **Ordering → Fulfillment**: Ordering emits `OrderPlaced` events; Fulfillment consumes them to start picking
- **Fulfillment → Billing**: Fulfillment emits `ShipmentDispatched` events; Billing consumes them to generate invoices
- **Ordering ↔ Billing**: Shared types for `CustomerId` and `Money`
```

The skill infers which structure applies:

- If `.pi/contexts/GLOSSARY-MAP.md` exists, read it to find contexts
- If only `.pi/contexts/GLOSSARY.md` exists, single context
- If neither exists, create `.pi/contexts/GLOSSARY.md` lazily when the first term is resolved

When multiple contexts exist, infer which one the current topic relates to. If unclear, ask.
