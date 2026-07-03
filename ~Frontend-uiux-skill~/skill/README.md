# Design Critic — The Tasteful Frontend Skill

> A Claude Skill that acts like a senior design engineer + fashion critic for frontend UI/UX generation. It refuses to ship generic AI-looking output (indigo gradients, Inter font, three equal cards, em-dash separators, glassmorphism, missing accessibility states). It forces a Design Read before generating, critiques the plan against 80+ codable rules, runs deterministic verification scripts, and only ships when the inner critic approves.

## Quick start

1. **Install:** Copy the `design-critic/` folder into your `.claude/skills/` directory (or equivalent for your AI tool).
2. **Trigger:** Ask Claude to build any frontend UI — "make me a landing page", "build a dashboard", "design a pricing page". The skill triggers automatically.
3. **Verify:** After generation, run the deterministic scripts:
   ```bash
   python3 scripts/check-a11y.py path/to/component.tsx
   python3 scripts/check-contrast.py --css globals.css
   python3 scripts/validate-output.py path/to/component.tsx
   ```

## What it does

1. **Ingests your brief** — extracts page type, vibe, audience, brand assets, constraints
2. **Forms a Design Read** — one line: "Swiss minimal, high density, low motion — Inter Variable, 8pt grid, single accent, no gradients"
3. **Critiques the plan** — rejects the plan if it contains any of 25 anti-patterns (indigo default, Inter without justification, three equal cards, em-dash separators, gradient text, glassmorphism, etc.)
4. **Generates** — only after the critic approves, using the correct generation order (tokens → primitives → components → page)
5. **Self-reviews** — 7-item checklist (hierarchy, spacing, contrast, mobile-first, dark mode, reduced-motion, focus)
6. **Polishes** — layered shadows, nested border radius, text-wrap: balance, hover lifts, press scale, skeleton loaders

## Architecture

```
design-critic/
├── SKILL.md                      # ~280 lines — the load-bearing body (under 500-line guidance)
├── references/                   # 14 files, loaded on demand
│   ├── 00-overview.md            # routing table
│   ├── aesthetics.md             # 3 dials + 5 named registers (the taste core)
│   ├── anti-patterns.md          # 25 AI tells ban list (highest leverage)
│   ├── layout-failures.md        # 50 idiotic layout mistakes (overlap, positioning, sizing) — NEW
│   ├── typography.md             # modular scale, line-height, font choices
│   ├── color.md                  # OKLCH, 60-30-10, 12-step scales, dark mode
│   ├── layout.md                 # 8pt grid, Flexbox/Grid, modern CSS
│   ├── motion.md                 # duration, easing, Framer Motion presets
│   ├── accessibility.md          # WCAG 2.2 SC list, ARIA rules, focus
│   ├── states.md                 # 8 mandatory component states
│   ├── responsive.md             # mobile-first, breakpoints, container queries
│   ├── design-tokens.md          # 3-tier token architecture, extract-tokens
│   ├── brand.md                  # brand register (landing pages, marketing)
│   └── product.md                # product register (dashboards, admin)
├── scripts/                      # 4 deterministic scripts (no LLM, no network)
│   ├── check-a11y.py             # axe-core-like accessibility checker
│   ├── check-contrast.py         # WCAG contrast ratio calculator
│   ├── extract-tokens.py         # extract design tokens from existing codebase
│   └── validate-output.py        # anti-pattern + layout-failure detector + structural validator
├── evals/                        # public eval suite (credibility via measurement)
│   └── evals.json                # 8 test prompts with assertions
└── README.md                     # this file
```

**Total: 4,734 lines across 20 files. Per-turn load: ~273 lines (SKILL.md) + 1-2 reference files on demand.**

## The 5 named aesthetic registers

1. **Swiss Minimal** — SaaS, dev tools, dashboards (Linear, Vercel, Stripe)
2. **Editorial Serif** — content sites, agencies, premium brands (Stripe Press, NYT)
3. **Brutalist** — creative agencies, portfolios, experimental (Are.na, Read.cv)
4. **Bento-Modern** — product showcases, feature pages (Apple, Arc)
5. **Soft-Organic** — consumer, wellness, lifestyle (Calm, Headspace)

## The 3 dials

Every Design Read specifies 3 dials (1-10 each):
- **Variance** — how much visual variation in the layout
- **Motion** — how much animation and interaction feedback
- **Density** — how much information per screen

## The 25 anti-patterns (refusal triggers)

The critic refuses to ship if ANY of these appear:
- Indigo/violet/purple primary without brand justification
- Inter typeface without justification
- Three equal-height cards in a row
- Em-dash (—) as separator in headings
- Section-number eyebrows ("01 — Features")
- Version labels in heroes ("v3.0")
- Gradient text headlines
- Glassmorphism on content surfaces
- Neumorphism
- `position: absolute` for non-decorative layout
- `transition: all`
- `outline: none` without `:focus-visible`
- WCAG AA contrast failure
- Missing `prefers-reduced-motion`
- Light-only design (no dark mode)
- Missing component states (8 mandatory)
- "No data" empty state
- Pure `#000` / `#fff` backgrounds
- Mixed border radii
- Animating width/height/top/left/margin/padding
- `disabled` attribute with tooltip
- Generic step labels ("Step 1", "Step 2")
- `border-t` + `border-b` on every row
- Decorative status dots
- Weather/locale strips in heroes

## Evals

The skill ships a public eval suite (`evals/evals.json`) with 8 test prompts:
1. Hero section (SaaS)
2. Dashboard (analytics)
3. Form (settings)
4. Pricing page
5. FAQ accordion
6. Marketing landing page (agency)
7. Animated card grid
8. Presentation slide

Each prompt has 10+ assertions that can be checked programmatically. Run with-skill vs without-skill to measure the delta. **Publish your results** — none of the top 3 public design skills (Impeccable, Taste Skill, UI UX Pro Max) publishes eval results. This one does.

## Research basis

This skill is built on a 56-page research report (`/home/z/my-project/download/AI_Skill_Frontend_UIUX_Research_Report.pdf`) synthesizing 150+ sources, including:
- WebAIM Million 2026 (95.9% of homepages fail WCAG)
- Microsoft A11y LLM Eval (skill lifts pass rate from 12% to 86%)
- Design2Code, WebGen-Bench (academic benchmarks)
- Impeccable (43K stars), Taste Skill (55K), UI UX Pro Max (100K) — direct SKILL.md reads
- Rauno Freiberg's craft principles, Vercel Web Interface Guidelines
- Anthropic's Complete Guide to Building Skills for Claude

## License

MIT — use it, fork it, improve it. Publish your eval results.
