# 00-Overview — Reference File Routing

> Read this file first when the skill triggers. It tells you which reference file to read next based on the task.

## Quick routing table

| User asks for | Read these files (in order) |
|---|---|
| Landing page (any kind) | `aesthetics.md` → `brand.md` → `anti-patterns.md` |
| Dashboard / admin tool | `aesthetics.md` → `product.md` → `states.md` |
| Form / input / settings | `states.md` → `accessibility.md` |
| Hero section | `aesthetics.md` → `typography.md` → `anti-patterns.md` |
| Pricing page | `brand.md` → `typography.md` → `aesthetics.md` |
| FAQ / help center | `product.md` → `states.md` |
| Presentation slide | `typography.md` → `color.md` |
| Animated UI / micro-interactions | `motion.md` → `aesthetics.md` |
| Component (button, card, modal, etc.) | `states.md` → `aesthetics.md` |
| Marketing page (multi-section) | `brand.md` → `aesthetics.md` → `typography.md` |
| Portfolio / agency site | `aesthetics.md#brutalist` → `typography.md` |
| Blog / editorial | `aesthetics.md#editorial-serif` → `typography.md` |
| Existing project (has brand assets) | Run `scripts/extract-tokens.py` → `design-tokens.md` |
| Responsive / mobile-specific | `responsive.md` → `layout.md` |
| Dark mode specifically | `color.md` → `aesthetics.md` |
| Accessibility audit / fix | `accessibility.md` → `anti-patterns.md` |
| Layout broken / overlap / misalignment | `layout-failures.md` (ALWAYS read this when fixing layout issues) |

**Note:** `layout-failures.md` is now read alongside `anti-patterns.md` for any task that involves positioning, sizing, alignment, or responsive behavior. It catalogs the 50 most idiotic layout mistakes AI makes (overlap, blind positioning, z-index chaos, fixed-width disasters, etc.) with deterministic fixes.

## When to read which file

### Always read (on every trigger)
1. `SKILL.md` — already loaded
2. `anti-patterns.md` — the AI tells ban list (scan the index on every trigger)

### Read on demand (based on task)

- **`aesthetics.md`** — read when forming the Design Read. Contains the 3 dials and 5 named aesthetic registers with complete token sets.
- **`typography.md`** — read when the task involves text-heavy UI (headlines, body copy, reading). Contains modular scale ratios, line-height rules, font choices, fluid type.
- **`color.md`** — read when the task involves color decisions (palette, contrast, dark mode). Contains 60-30-10 rule, OKLCH, 12-step scales, contrast targets, dark mode technique.
- **`layout.md`** — read when the task involves spatial arrangement (grid, spacing, alignment). Contains 8pt grid, Flexbox/Grid rules, container queries, modern CSS.
- **`motion.md`** — read when the task involves animation or interaction. Contains duration rules, easing curves, Framer Motion spring presets, reduced-motion.
- **`accessibility.md`** — read when the task involves forms, interactive elements, or when the user mentions accessibility. Contains WCAG 2.2 SC list, ARIA rules, focus management, touch targets.
- **`states.md`** — read when generating any data-bound component. Contains the 8 mandatory states with implementation patterns.
- **`responsive.md`** — read when the task is mobile-specific or when the user mentions breakpoints. Contains mobile-first rules, breakpoint reasoning, View Transitions.
- **`design-tokens.md`** — read when the project has existing brand assets. Contains how to detect and respect existing tokens, token architecture (3-tier: primitive → semantic → component).
- **`brand.md`** — read when generating landing pages, marketing pages, campaigns, portfolios. Contains brand register rules (high variance, expressive, narrative).
- **`product.md`** — read when generating dashboards, admin tools, internal apps. Contains product register rules (low variance, dense, functional).

## File sizes (for context budget planning)

| File | Approximate lines | When to load |
|---|---|---|
| SKILL.md | ~400 | Always (on trigger) |
| anti-patterns.md | ~400 | Always (scan index) |
| aesthetics.md | ~500 | When forming Design Read |
| typography.md | ~200 | Text-heavy tasks |
| color.md | ~250 | Color decisions |
| layout.md | ~200 | Spatial arrangement |
| motion.md | ~200 | Animation tasks |
| accessibility.md | ~300 | Forms / a11y tasks |
| states.md | ~250 | Data-bound components |
| responsive.md | ~150 | Mobile / breakpoints |
| design-tokens.md | ~200 | Existing brand assets |
| brand.md | ~150 | Landing pages |
| product.md | ~150 | Dashboards |

Total: ~3,150 lines across all reference files. But per-turn load is bounded: SKILL.md + anti-patterns.md (index scan) + 1-2 relevant references = ~1,000 lines max per turn. This is within Anthropic's <500-line SKILL.md guidance (the body) plus on-demand references.
