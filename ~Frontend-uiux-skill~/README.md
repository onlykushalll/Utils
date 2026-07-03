# Design Critic — Complete Bundle

> The AI skill that acts like a senior design engineer + fashion critic for frontend UI/UX. It refuses to ship generic AI-looking output, forces a Design Read before generating, critiques the plan against 75+ anti-patterns and layout failures, runs deterministic verification scripts, and only ships when the inner critic approves.

## What's in this bundle

```
design-critic-bundle/
├── README.md                          ← you are here
├── research/
│   └── AI_Skill_Frontend_UIUX_Research_Report.pdf   (56 pages, 150+ sources)
└── skill/
    ├── SKILL.md                       (291 lines — the load-bearing body)
    ├── README.md                      (skill-specific readme)
    ├── references/                    (14 files, 4,246 lines, loaded on demand)
    │   ├── 00-overview.md             (routing table)
    │   ├── aesthetics.md              (3 dials + 5 named aesthetic registers)
    │   ├── anti-patterns.md           (25 AI tells ban list)
    │   ├── layout-failures.md         (50 idiotic layout mistakes + 40-item checklist)
    │   ├── typography.md              (modular scale, line-height, font choices)
    │   ├── color.md                   (OKLCH, 60-30-10, 12-step scales, dark mode)
    │   ├── layout.md                  (8pt grid, Flexbox/Grid, modern CSS)
    │   ├── motion.md                  (duration, easing, Framer Motion presets)
    │   ├── accessibility.md           (WCAG 2.2 SC list, ARIA rules, focus)
    │   ├── states.md                  (8 mandatory component states)
    │   ├── responsive.md              (mobile-first, breakpoints, container queries)
    │   ├── design-tokens.md           (3-tier token architecture)
    │   ├── brand.md                   (brand register — landing pages, marketing)
    │   └── product.md                 (product register — dashboards, admin)
    ├── scripts/                       (4 deterministic scripts, no LLM, no network)
    │   ├── check-a11y.py              (axe-core-like accessibility checker)
    │   ├── check-contrast.py          (WCAG contrast ratio calculator)
    │   ├── extract-tokens.py          (extract design tokens from existing codebase)
    │   └── validate-output.py         (anti-pattern + layout-failure detector)
    └── evals/                         (public eval suite)
        ├── evals.json                 (8 test prompts with 80+ assertions)
        ├── test_bad_output.html       (deliberately-bad sample for testing)
        └── test_layout_failures.html  (layout-failure sample for testing)
```

## Total stats
- **23 files**
- **6,188 lines** of skill content
- **56-page research report** (150+ cited sources)
- **4 deterministic scripts** (tested and working)
- **75+ refusal triggers** (25 anti-patterns + 50 layout failures)
- **5 named aesthetic registers** (Swiss Minimal, Editorial Serif, Brutalist, Bento-Modern, Soft-Organic)
- **3 dials** (variance, motion, density — 1-10 each)
- **8 test prompts** with measurable assertions

## How to install

1. Unzip this bundle.
2. Copy the `skill/` folder's contents into your AI tool's skills directory:
   - **Claude Code:** `~/.claude/skills/design-critic/`
   - **Cursor:** `.cursor/skills/design-critic/` (Cursor supports Claude Skills)
   - **Codex:** `.agents/skills/design-critic/`
   - **Other:** check your tool's documentation for SKILL.md support
3. Ask your AI to build any UI — "make me a landing page", "build a dashboard", "design a pricing page". The skill triggers automatically.

## How to verify it works

After generating any UI, run the deterministic scripts:

```bash
python3 skill/scripts/check-a11y.py path/to/your/component.tsx
python3 skill/scripts/check-contrast.py --css path/to/your/styles.css
python3 skill/scripts/validate-output.py path/to/your/component.tsx
```

If any script reports errors, the skill failed — fix the issues and regenerate.

## What the skill does (the 6-step workflow)

1. **Ingest the brief** — extract page type, vibe, audience, brand assets, constraints
2. **Form a Design Read** — one line: "Swiss minimal, high density, low motion — Inter Variable, 8pt grid, single accent, no gradients"
3. **Critique the plan** — reject if any of 75+ anti-patterns or layout failures present
4. **Generate** — only after the critic approves (tokens → primitives → components → page)
5. **Self-review** — 7-item checklist + layout critic pass + run deterministic scripts
6. **Polish** — layered shadows, nested border radius, text-wrap: balance, hover lifts, skeleton loaders

## The 5 aesthetic registers

1. **Swiss Minimal** — SaaS, dev tools, dashboards (Linear, Vercel, Stripe)
2. **Editorial Serif** — content sites, agencies, premium brands (Stripe Press, NYT)
3. **Brutalist** — creative agencies, portfolios, experimental (Are.na, Read.cv)
4. **Bento-Modern** — product showcases, feature pages (Apple, Arc)
5. **Soft-Organic** — consumer, wellness, lifestyle (Calm, Headspace)

## The 75+ refusal triggers

The skill refuses to ship if ANY of these appear:

**25 anti-patterns (the AI tells):** indigo/violet default, Inter without justification, three equal cards, em-dash separators, section-number eyebrows, version labels in heroes, gradient text, glassmorphism, neumorphism, `position: absolute` for layout, `transition: all`, `outline: none` without `:focus-visible`, WCAG contrast failures, missing `prefers-reduced-motion`, light-only design, missing component states, "No data" empty states, pure `#000`/`#fff`, mixed border radii, animating layout properties, + 5 more.

**50 layout failures (the idiotic mistakes):** `position: absolute` for primary layout, `float` for layout, `display: table`, fixed pixel widths, missing `box-sizing` reset, `overflow: hidden` on body, `z-index: 9999` escalation, arbitrary spacing off 8pt grid, `line-height` for vertical centering, desktop-first media queries, `100vw` (horizontal scroll), touch targets < 44px, `!important` escalation, inline styles, missing image dimensions (CLS), missing `<label>` association, no focus trap in modals, no Escape handler, background still scrollable, + 32 more.

## Research basis

The skill is built on a 56-page research report synthesizing 150+ primary sources, including:
- WebAIM Million 2026 (95.9% of homepages fail WCAG)
- Microsoft A11y LLM Eval (skill lifts pass rate from 12% to 86%)
- Design2Code, WebGen-Bench (academic benchmarks)
- Impeccable (43K stars), Taste Skill (55K), UI UX Pro Max (100K) — direct SKILL.md reads
- Rauno Freiberg's craft principles, Vercel Web Interface Guidelines
- Anthropic's Complete Guide to Building Skills for Claude

The full research report is in `research/AI_Skill_Frontend_UIUX_Research_Report.pdf`.

## License

MIT — use it, fork it, improve it. Publish your eval results.

---

**Built by Z.ai Research · July 2026 · Phase 1 (research) + Phase 2 (skill) complete**
