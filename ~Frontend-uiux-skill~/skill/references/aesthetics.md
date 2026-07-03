# Aesthetics — The 3 Dials and 5 Named Registers

> This file is the taste core of the skill. The 3 dials (variance, motion, density) are the abstraction two top skills independently arrived at. The 5 named registers are complete token sets that map to real premium UI aesthetics.

## Table of Contents
1. The 3 Dials
2. Dial Inference from Brief Signals
3. The 5 Named Aesthetic Registers
   - Swiss Minimal
   - Editorial Serif
   - Brutalist
   - Bento-Modern
   - Soft-Organic
4. Craft Details (the polish pass)

---

## 1. The 3 Dials

Every Design Read specifies 3 dials, each 1-10. These gate downstream rules.

### Variance (1-10)
How much visual variation in the layout.

| Level | What it means |
|---|---|
| 1-2 | Strict grid, uniform components, no surprises. Every card same size. |
| 3-4 | Some variation in card sizes, occasional full-bleed element, minor rhythm. |
| 5-6 | Mixed sizes, bento-grid feel, deliberate asymmetry, 1-2 "hero" elements per page. |
| 7-8 | Irregular layouts, mixed component sizes, strong visual rhythm, experimental. |
| 9-10 | Full brutalist, broken grid, intentional chaos, every element a different size. |

### Motion (1-10)
How much animation and interaction feedback.

| Level | What it means |
|---|---|
| 1-2 | Static. Only opacity transitions (fade in/out). No transforms. ≤100ms. |
| 3-4 | Subtle hover lifts (`translateY(-2px)`), 150ms transitions, one entrance animation. |
| 5-6 | Hover + press + focus animations, 200ms transitions, scroll-triggered reveals, spring physics on drag. |
| 7-8 | Full choreography, layout animations, page transitions (View Transitions API), staggered reveals. |
| 9-10 | Experimental motion, physics-based everything, gesture-driven, 60fps choreography. |

### Density (1-10)
How much information per screen.

| Level | What it means |
|---|---|
| 1-2 | Generous whitespace, 1 element per section, large type (hero ≥ 48px, body ≥ 18px). |
| 3-4 | Balanced, 2-3 elements per section, medium type (hero 32-48px, body 16px). |
| 5-6 | Standard SaaS density, 3-4 elements per section, body 15-16px. |
| 7-8 | Dense, 4-6 elements per section, small type (body 14px), data-heavy tables. |
| 9-10 | Trading terminal density, 6+ elements per section, body 12-13px, compact everything. |

---

## 2. Dial Inference from Brief Signals

When the user doesn't specify dials, infer from page type and audience:

| Page type | Variance | Motion | Density |
|---|---|---|---|
| Landing page (SaaS) | 4 | 5 | 3 |
| Landing page (consumer) | 6 | 6 | 3 |
| Dashboard (analytics) | 3 | 3 | 8 |
| Dashboard (ops/admin) | 3 | 3 | 7 |
| Form (settings) | 2 | 2 | 5 |
| Form (checkout) | 3 | 3 | 4 |
| Marketing page | 6 | 6 | 3 |
| Pricing page | 4 | 4 | 5 |
| FAQ / help | 3 | 2 | 5 |
| Presentation slide | 5 | 4 | 4 |
| Portfolio / agency | 8 | 6 | 4 |
| Blog / editorial | 4 | 3 | 4 |
| E-commerce product | 5 | 5 | 6 |
| Email template | 2 | 1 | 5 |

| Audience | Density adjustment |
|---|---|
| Developers / power users | +2 density |
| Designers / creatives | -1 density, +2 variance |
| Executives | -2 density (more whitespace, bigger type) |
| General consumers | 0 (default) |
| Elderly / accessibility-first | -3 density, +1 contrast |

---

## 3. The 5 Named Aesthetic Registers

### 3.1 Swiss Minimal

**Best for:** SaaS, dev tools, dashboards, admin apps, any "professional" B2B product.
**References:** Linear, Vercel, Stripe, Raycast, Notion (in its restrained moments).

**Complete token set:**

```css
:root {
  /* Color — monochrome + 1 accent */
  --bg: oklch(0.98 0 0);              /* off-white */
  --surface: oklch(1 0 0);            /* pure white for cards (acceptable here) */
  --surface-2: oklch(0.96 0 0);       /* subtle gray */
  --border: oklch(0.90 0 0);
  --text: oklch(0.15 0 0);            /* off-black */
  --text-muted: oklch(0.45 0 0);
  --accent: oklch(0.55 0.15 250);     /* brand blue — REPLACE with user's brand */
  --accent-hover: oklch(0.50 0.15 250);

  /* Dark mode */
  /* In @media (prefers-color-scheme: dark):
     --bg: oklch(0.15 0 0);
     --surface: oklch(0.18 0 0);
     --surface-2: oklch(0.22 0 0);
     --border: oklch(0.25 0 0);
     --text: oklch(0.95 0 0);
     --text-muted: oklch(0.65 0 0);
  */

  /* Typography — Inter Variable or Geist */
  --font-sans: 'Geist', 'Inter', system-ui, sans-serif;
  --font-mono: 'Geist Mono', 'JetBrains Mono', monospace;

  /* Type scale — 1.250 (major third) */
  --text-xs: 0.75rem;    /* 12px */
  --text-sm: 0.875rem;   /* 14px */
  --text-base: 1rem;     /* 16px */
  --text-lg: 1.25rem;    /* 20px */
  --text-xl: 1.5rem;     /* 24px */
  --text-2xl: 2rem;      /* 32px */
  --text-3xl: 2.5rem;    /* 40px */
  --text-4xl: 3rem;      /* 48px — hero */

  /* Spacing — 8pt grid */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 24px;
  --space-6: 32px;
  --space-7: 48px;
  --space-8: 64px;
  --space-9: 88px;

  /* Radius — 4-token scale */
  --radius-sm: 4px;
  --radius-md: 8px;
  --radius-lg: 16px;
  --radius-full: 9999px;

  /* Shadows — Rauno's tokens */
  --shadow-small: 0 5px 10px rgba(0,0,0,.12);
  --shadow-medium: 0 8px 30px rgba(0,0,0,.12);
  --shadow-large: 0 30px 60px rgba(0,0,0,.12);
  --shadow-tooltip: 0 4px 8px rgba(0,0,0,.04), 0 1px 1px rgba(0,0,0,.02);

  /* Motion — snappy easing */
  --ease-snappy: cubic-bezier(0.2, 0.8, 0.2, 1);
  --duration-fast: 150ms;
  --duration-normal: 200ms;
  --duration-slow: 300ms;
}
```

**Rules:**
- No gradients. Anywhere. Solid colors only.
- No drop shadows on text. Ever.
- Icons: Lucide, 20px, 1.5px stroke, `currentColor`.
- Container width: 1200px max for marketing, 100% for dashboards.
- Section padding: `py-16` (64px) minimum on marketing pages.
- Buttons: `h-9 px-4 text-sm font-medium rounded-md` default. `h-10 px-6` for primary CTA.
- Cards: `rounded-lg border border-border bg-surface p-6`. No shadow by default. Add `shadow-small` on hover.
- Tables: no zebra striping by default. Use `divide-y divide-border` only.

---

### 3.2 Editorial Serif

**Best for:** Content sites, blogs, agencies, premium brands, luxury, long-form reading.
**References:** Stripe Press, NYT, The Verge (in its better moments), Pentagram, boutique agencies.

**Complete token set:**

```css
:root {
  /* Color — warm monochrome + 1 muted accent */
  --bg: oklch(0.97 0.005 80);         /* warm off-white */
  --surface: oklch(0.99 0 0);
  --surface-2: oklch(0.94 0.005 80);
  --border: oklch(0.88 0.005 80);
  --text: oklch(0.20 0.01 80);        /* warm off-black */
  --text-muted: oklch(0.50 0.01 80);
  --accent: oklch(0.45 0.10 25);      /* muted terracotta — REPLACE */

  /* Typography — serif headlines + sans body */
  --font-serif: 'Playfair Display', 'Times New Roman', serif;
  --font-sans: 'Inter', system-ui, sans-serif;
  --font-mono: 'JetBrains Mono', monospace;

  /* Type scale — 1.333 (perfect fourth) for more drama */
  --text-xs: 0.75rem;
  --text-sm: 0.875rem;
  --text-base: 1.125rem;   /* 18px — larger body for reading */
  --text-lg: 1.5rem;
  --text-xl: 2rem;
  --text-2xl: 2.667rem;    /* 42px */
  --text-3xl: 3.5rem;      /* 56px */
  --text-4xl: 4.75rem;     /* 76px — large hero */

  /* Spacing — generous, 8pt grid */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 16px;
  --space-4: 24px;
  --space-5: 32px;
  --space-6: 48px;
  --space-7: 64px;
  --space-8: 96px;
  --space-9: 128px;        /* extra-large for editorial */

  /* Radius — minimal, sharp */
  --radius-sm: 2px;
  --radius-md: 4px;
  --radius-lg: 8px;
  --radius-full: 9999px;

  /* Shadows — subtle */
  --shadow-small: 0 2px 8px rgba(0,0,0,.06);
  --shadow-medium: 0 8px 24px rgba(0,0,0,.08);
  --shadow-large: 0 24px 48px rgba(0,0,0,.10);

  /* Motion — slow, deliberate */
  --ease-editorial: cubic-bezier(0.16, 1, 0.3, 1);
  --duration-slow: 400ms;
  --duration-slower: 600ms;
}
```

**Rules:**
- Headlines in serif, body in sans. Never the reverse.
- Generous line-height for body: 1.7-1.8 (reading-optimized).
- `text-wrap: pretty` on paragraphs, `text-wrap: balance` on headlines.
- Full-bleed images. No rounded corners on images.
- Drop caps on first paragraph of articles (optional, but classy).
- Measure (line length): 65-75 characters for body text. Use `max-width: 65ch`.
- Section spacing: `py-24` to `py-32` (96-128px). More breathing room than Swiss Minimal.
- No icons in body copy. Icons only in nav and UI chrome.

---

### 3.3 Brutalist

**Best for:** Creative agencies, portfolios, experimental projects, art/design brands.
**References:** Are.na, Read.cv, MSR (Metal Society Records), Are.na, agency sites.

**Complete token set:**

```css
:root {
  /* Color — high contrast, often 2-3 solid colors */
  --bg: oklch(1 0 0);                 /* pure white (acceptable in brutalist) */
  --surface: oklch(1 0 0);
  --border: oklch(0 0 0);             /* pure black borders */
  --text: oklch(0 0 0);               /* pure black text */
  --text-muted: oklch(0.40 0 0);
  --accent: oklch(0.65 0.25 25);      /* one jarring accent — red, yellow, electric blue */

  /* Typography — mono or grotesque */
  --font-mono: 'JetBrains Mono', 'Courier New', monospace;
  --font-sans: 'Space Grotesk', 'Helvetica Neue', sans-serif;

  /* Type scale — large, dramatic */
  --text-xs: 0.75rem;
  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.5rem;
  --text-xl: 2rem;
  --text-2xl: 3rem;
  --text-3xl: 5rem;
  --text-4xl: 8rem;                   /* enormous hero */

  /* Spacing — inconsistent intentionally, but base 8px */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 16px;
  --space-4: 24px;
  --space-5: 32px;
  --space-6: 48px;
  --space-7: 64px;
  --space-8: 96px;

  /* Radius — ZERO. Hard edges. */
  --radius-sm: 0;
  --radius-md: 0;
  --radius-lg: 0;
  --radius-full: 0;

  /* Shadows — NONE. Flat. */
  --shadow-small: none;
  --shadow-medium: none;
  --shadow-large: none;

  /* Motion — abrupt or none */
  --ease-brutalist: steps(4, end);
  --duration-instant: 0ms;
  --duration-fast: 50ms;
}
```

**Rules:**
- No rounded corners. No shadows. No gradients. No blurs.
- Borders are `2px` or `4px` solid black. Not 1px.
- Type can be enormous. Hero text at 8rem (128px) is normal.
- Layout can break the grid intentionally. Asymmetry is the point.
- Hover states: invert colors (`bg-black text-white` on hover). Instant, no transition.
- Marquee text, scrolling tickers, and visible "raw HTML" elements are encouraged.
- WCAG contrast is easy here (black on white) but focus rings must be 4px+ to be visible.

---

### 3.4 Bento-Modern

**Best for:** Product showcases, feature pages, Apple-style marketing, landing pages with multiple features.
**References:** Apple (iOS 17+ marketing), Arc Browser, Linear (some pages), Vercel (some pages).

**Complete token set:**

```css
:root {
  /* Color — soft monochrome + layered surfaces */
  --bg: oklch(0.98 0 0);
  --surface: oklch(1 0 0);
  --surface-2: oklch(0.96 0 0);
  --surface-3: oklch(0.93 0 0);
  --border: oklch(0.90 0 0);
  --text: oklch(0.15 0 0);
  --text-muted: oklch(0.45 0 0);
  --accent: oklch(0.55 0.18 250);     /* REPLACE */

  /* Typography — Geist or Inter */
  --font-sans: 'Geist', 'Inter', system-ui, sans-serif;

  /* Type scale — 1.200 (minor third) for density */
  --text-xs: 0.75rem;
  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.125rem;
  --text-xl: 1.5rem;
  --text-2xl: 1.875rem;
  --text-3xl: 2.5rem;
  --text-4xl: 3.5rem;

  /* Spacing — 8pt grid */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 24px;
  --space-6: 32px;
  --space-7: 48px;
  --space-8: 64px;

  /* Radius — larger, softer */
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 20px;
  --radius-xl: 28px;
  --radius-full: 9999px;

  /* Shadows — layered, soft */
  --shadow-small: 0 1px 2px rgba(0,0,0,.04), 0 1px 3px rgba(0,0,0,.06);
  --shadow-medium: 0 4px 8px rgba(0,0,0,.04), 0 8px 16px rgba(0,0,0,.06);
  --shadow-large: 0 12px 24px rgba(0,0,0,.06), 0 24px 48px rgba(0,0,0,.08);
  --shadow-glow: 0 0 0 1px rgba(0,0,0,.04), 0 4px 24px rgba(0,0,0,.06);

  /* Motion — smooth, springy */
  --ease-smooth: cubic-bezier(0.32, 0.72, 0, 1);
  --duration-fast: 200ms;
  --duration-normal: 300ms;
  --duration-slow: 500ms;
}
```

**Rules:**
- Bento grid: 12-column grid, cards span 2-6 columns each, varying heights.
- Cards have larger radius (12-20px) and layered shadows.
- Micro-interactions on hover: subtle scale (1.02), shadow lift, icon animation.
- Background mesh gradients (very subtle, 5% opacity) are acceptable for depth.
- Glassmorphism is acceptable ONLY on overlay elements (modals, command palettes), never on content cards.
- Icons: Phosphor (multi-weight) or Lucide. 24px, 1.5px stroke.
- Each bento card should have a clear focal point (icon, illustration, or screenshot).

---

### 3.5 Soft-Organic

**Best for:** Consumer, wellness, lifestyle, food, family, accessibility-first products.
**References:** Notion (consumer moments), Calm, Headspace, consumer iOS apps.

**Complete token set:**

```css
:root {
  /* Color — warm, soft, muted */
  --bg: oklch(0.97 0.01 80);          /* warm cream */
  --surface: oklch(0.99 0.005 80);
  --surface-2: oklch(0.95 0.01 80);
  --border: oklch(0.90 0.01 80);
  --text: oklch(0.25 0.01 80);        /* warm dark brown-black */
  --text-muted: oklch(0.50 0.01 80);
  --accent: oklch(0.65 0.12 60);      /* warm coral — REPLACE */

  /* Typography — rounded sans */
  --font-sans: 'Nunito', 'Inter', system-ui, sans-serif;
  --font-rounded: 'Nunito', 'Quicksand', sans-serif;

  /* Type scale — 1.250 (major third) */
  --text-xs: 0.75rem;
  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.25rem;
  --text-xl: 1.5rem;
  --text-2xl: 2rem;
  --text-3xl: 2.5rem;
  --text-4xl: 3rem;

  /* Spacing — 8pt grid, generous */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 24px;
  --space-6: 32px;
  --space-7: 48px;
  --space-8: 64px;

  /* Radius — large, very rounded */
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 20px;
  --radius-xl: 32px;
  --radius-full: 9999px;

  /* Shadows — soft, diffuse */
  --shadow-small: 0 2px 8px rgba(0,0,0,.04);
  --shadow-medium: 0 8px 24px rgba(0,0,0,.06);
  --shadow-large: 0 16px 40px rgba(0,0,0,.08);
  --shadow-inner: inset 0 2px 4px rgba(0,0,0,.04);

  /* Motion — gentle, slow */
  --ease-gentle: cubic-bezier(0.4, 0, 0.2, 1);
  --duration-gentle: 300ms;
  --duration-slower: 500ms;
}
```

**Rules:**
- Rounded corners everywhere (16px minimum on cards, 12px on inputs, 9999px on pills/buttons).
- Soft, diffuse shadows. Never harsh.
- Warm color palette. Avoid pure blue (too clinical). Prefer coral, peach, sage, terracotta.
- Gentle motion: 300ms+ durations, `cubic-bezier(0.4, 0, 0.2, 1)`. No snappy or abrupt.
- Icons: Phosphor (regular or bold weight), 24px. Lucide is too sharp for this aesthetic.
- Illustrations: yes, encouraged. Hand-drawn or soft 3D style.
- Generous whitespace. Don't crowd.

---

## 4. Craft Details (the polish pass)

These are the details that separate "acceptable" from "premium." Apply in Step 6 (Polish) after the checklist passes.

### Layered shadows (not single-layer)
Single-layer shadows look amateur. Layer 2-3 shadows for depth:
```css
/* Tooltip — two layers, very subtle */
box-shadow: 0 4px 8px rgba(0,0,0,.04), 0 1px 1px rgba(0,0,0,.02);

/* Card on hover — two layers */
box-shadow: 0 4px 8px rgba(0,0,0,.04), 0 12px 24px rgba(0,0,0,.06);

/* Modal — three layers */
box-shadow: 0 8px 16px rgba(0,0,0,.08), 0 16px 32px rgba(0,0,0,.08), 0 32px 64px rgba(0,0,0,.08);
```

### Nested border radius (outer = inner + padding)
If a card has `rounded-lg (8px)` and `p-4 (16px)`, the inner image should be `rounded-md (4px)`, not `rounded-lg`. Formula: `inner_radius = outer_radius - padding`. If padding > outer_radius, inner = 0.

### `text-wrap: balance` on headings
Prevents bad ragged line breaks in headlines. Browser support: Baseline 2023+.
```css
h1, h2, h3 { text-wrap: balance; }
p { text-wrap: pretty; }
```

### `scrollbar-gutter: stable` on scrollable containers
Prevents layout shift when scrollbar appears/disappears.
```css
.scrollable { scrollbar-gutter: stable; }
```

### `field-sizing: content` on textareas
Auto-grows with content. No more `rows="3"` guessing.
```css
textarea { field-sizing: content; }
```

### Snappy easing for interaction feedback
```css
--ease-snappy: cubic-bezier(0.2, 0.8, 0.2, 1);
/* Use for: hover, press, toggle, tooltip, dropdown */
transition: transform 150ms var(--ease-snappy);
```

### Hover lifts
```css
.card:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-medium);
}
/* Don't forget the transition: transform 150ms var(--ease-snappy) */
```

### Press scale
```css
.button:active {
  transform: scale(0.98);
}
```

### Loading skeleton (not spinner)
For >500ms operations, use a skeleton (gray placeholder that pulses), not a spinner. Spinners are for <500ms or indeterminate-but-short operations.
```css
.skeleton {
  background: linear-gradient(90deg, var(--surface-2) 25%, var(--surface) 50%, var(--surface-2) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}
@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
```

### Real alt text
Every `<img>` must have descriptive alt text. Not "image", not "logo", not empty. Describe what the image shows in context.

### `prefers-reduced-motion` block (mandatory)
```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

### Dark mode inset-shadow borders (Rauno technique)
In dark mode, replace `border: 1px solid var(--border)` with:
```css
box-shadow: inset 0 0 0 1px hsla(0,0%,100%, .08);
```
Reads as "elevated" instead of "incised." This single rule differentiates premium dark mode from generic AI dark mode.

### `color-mix()` for tints and shades
```css
--accent-light: color-mix(in oklch, var(--accent) 80%, white);
--accent-dark: color-mix(in oklch, var(--accent) 80%, black);
```
Baseline 2023+. No more manual tint/shade calculation.

### Framer Motion spring presets
```js
// Default — general UI
{ type: "spring", stiffness: 100, damping: 10, mass: 1 }
// Gentle — hover lifts, tooltip pops
{ type: "spring", stiffness: 100, damping: 20 }
// Stiff — drag end snap-back, layout animations
{ type: "spring", stiffness: 400, damping: 30 }
// Slow — sheet present, page transition, hero entrance
{ type: "spring", stiffness: 50, damping: 20 }
// Wobbly — playful, NEVER in enterprise SaaS
{ type: "spring", stiffness: 200, damping: 10 }
```

---

*End of aesthetics reference. 5 registers × complete token sets × 3 dials = 150 possible aesthetic configurations. The critic picks the register that matches the brief, sets the dials, and enforces the tokens.*
