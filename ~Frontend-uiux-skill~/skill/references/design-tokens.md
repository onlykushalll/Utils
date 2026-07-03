# Design Tokens — Detect and Respect Existing Brand Assets

> Every skill assumes a greenfield project where the model picks the palette. In real redesigns, the brand colors, logo, typeface, and photography style already exist. This file explains how to detect and respect them.

## The 3-tier token architecture

### Tier 1: Primitive tokens (raw values)

Defined once in `:root` or a tokens file. These are the raw OKLCH/HSL/RGB values.

```css
:root {
  /* Color primitives */
  --blue-1: oklch(0.99 0.01 250);
  --blue-2: oklch(0.97 0.02 250);
  /* ... */
  --blue-9: oklch(0.55 0.15 250);
  --blue-10: oklch(0.50 0.15 250);
  --blue-11: oklch(0.40 0.12 250);
  --blue-12: oklch(0.20 0.05 250);

  /* Typography primitives */
  --font-geist: 'Geist', system-ui, sans-serif;
  --font-playfair: 'Playfair Display', serif;

  /* Spacing primitives */
  --space-1: 4px;
  --space-2: 8px;
  /* ... */
}
```

### Tier 2: Semantic tokens (meaning-based)

Map to primitives. These are what components reference. Change between light/dark mode.

```css
:root {
  /* Color semantics */
  --background: oklch(0.98 0 0);
  --surface: oklch(1 0 0);
  --surface-2: oklch(0.96 0 0);
  --border: oklch(0.90 0 0);
  --text: oklch(0.15 0 0);
  --text-muted: oklch(0.45 0 0);
  --accent: var(--blue-9);
  --accent-foreground: var(--blue-12);
  --destructive: oklch(0.55 0.20 25);
  --success: oklch(0.55 0.15 145);

  /* Typography semantics */
  --font-sans: var(--font-geist);
  --font-serif: var(--font-playfair);
  --font-mono: 'Geist Mono', monospace;

  /* Spacing semantics */
  --gap-page: var(--space-6);      /* 32px */
  --gap-section: var(--space-7);   /* 48px */
  --gap-element: var(--space-4);   /* 16px */
}

@media (prefers-color-scheme: dark) {
  :root {
    --background: oklch(0.15 0 0);
    --surface: oklch(0.18 0 0);
    --surface-2: oklch(0.22 0 0);
    --border: oklch(0.25 0 0);
    --text: oklch(0.95 0 0);
    --text-muted: oklch(0.65 0 0);
    --accent: oklch(0.65 0.15 250);  /* lighter in dark mode */
  }
}
```

### Tier 3: Component tokens (component-specific)

Map to semantic tokens. Defined per component.

```css
.button {
  --button-bg: var(--accent);
  --button-fg: var(--accent-foreground);
  --button-padding-x: var(--space-4);
  --button-padding-y: var(--space-2);
  --button-radius: var(--radius-md);

  background: var(--button-bg);
  color: var(--button-fg);
  padding: var(--button-padding-y) var(--button-padding-x);
  border-radius: var(--button-radius);
}

.button:hover {
  --button-bg: var(--accent-hover);
}
```

**Why 3 tiers:** Re-theme by changing semantic tokens (1 place), not editing every component. Add a new brand by swapping primitive tokens. Components never reference primitives directly.

## How to detect existing tokens

Run `scripts/extract-tokens.py` on the user's codebase. It detects:

### 1. CSS custom properties

```css
/* In globals.css, theme.css, or any CSS file */
:root {
  --primary: #2c6886;
  --accent: #b2644a;
  --font-body: 'Inter', sans-serif;
}
```

### 2. Tailwind config

```js
// tailwind.config.js
module.exports = {
  theme: {
    extend: {
      colors: {
        primary: { DEFAULT: '#2c6886', hover: '#265a75' },
        accent: '#b2644a',
      },
      fontFamily: {
        sans: ['Inter', 'sans-serif'],
      },
    },
  },
};
```

### 3. CSS-in-JS theme objects

```js
// styled-components, emotion
const theme = {
  colors: {
    primary: '#2c6886',
    accent: '#b2644a',
  },
  fonts: {
    body: 'Inter, sans-serif',
  },
};
```

### 4. Design token files

```json
// tokens.json (W3C Design Tokens Format)
{
  "color": {
    "primary": { "value": "#2c6886" },
    "accent": { "value": "#b2644a" }
  }
}
```

### 5. Figma tokens (via Tokens Studio export)

Same JSON format as above.

## How to respect existing tokens

When the user has existing tokens:

1. **Run `extract-tokens.py`** at project start.
2. **Read the output** (`tokens.md` summary).
3. **Use those exact token names** in generated code. If the user has `--primary`, use `var(--primary)`, not `var(--accent)`.
4. **Do NOT introduce new tokens** unless absolutely necessary. If you must, follow the user's naming convention.
5. **Write `DESIGN.md`** with the extracted tokens for future reference.

## When the user has NO existing tokens

If the project is greenfield (no existing brand):

1. **Pick an aesthetic register** from `aesthetics.md` (Swiss Minimal default).
2. **Pick a primary color** based on industry (see `color.md` color psychology table).
3. **Generate the token set** and write it to `tailwind.config.js` + `globals.css`.
4. **Write `DESIGN.md`** with the chosen tokens for future reference.

## The persistence pattern

At project start, write two files:

### `PRODUCT.md` (project-level, written once)

```markdown
# Product: [Name]

## Audience
- Developers at mid-stage startups
- Technical, high density tolerance

## Brand
- Aesthetic: Swiss Minimal
- Primary color: oklch(0.55 0.15 250) (blue)
- Typeface: Geist (sans), Geist Mono (mono)
- Voice: Direct, technical, no marketing fluff

## Anti-references
- Do NOT make it look like [competitor]
- Avoid: gradients, glassmorphism, three-card grids

## Dials
- Variance: 3
- Motion: 3
- Density: 7

## Accessibility
- Target: WCAG 2.2 AA
- Touch targets: 44px minimum
```

### `DESIGN.md` (project-level, updated by `extract-tokens.py`)

```markdown
# Design System

## Colors (OKLCH)
- background: oklch(0.98 0 0)
- surface: oklch(1 0 0)
- border: oklch(0.90 0 0)
- text: oklch(0.15 0 0)
- text-muted: oklch(0.45 0 0)
- accent: oklch(0.55 0.15 250)
- accent-hover: oklch(0.50 0.15 250)

## Typography
- Font: Geist (sans), Geist Mono (mono)
- Scale: 1.250 (major third)
- Body: 16px / line-height 1.5
- H1: 48px / line-height 1.1
- H2: 32px / line-height 1.2

## Spacing
- Scale: 4, 8, 12, 16, 24, 32, 48, 64, 88px

## Radius
- sm: 4px, md: 8px, lg: 16px, full: 9999px

## Shadows
- small: 0 5px 10px rgba(0,0,0,.12)
- medium: 0 8px 30px rgba(0,0,0,.12)
- large: 0 30px 60px rgba(0,0,0,.12)

## Motion
- Easing: cubic-bezier(0.2, 0.8, 0.2, 1)
- Duration: 150ms (fast), 200ms (normal), 300ms (slow)
```

### Per-page overrides

For deviations from `DESIGN.md` on specific pages:

```markdown
# design-system/pages/pricing.md

## Deviations from DESIGN.md
- Variance: 4 (up from 3 — pricing page has more visual interest)
- Accent color: oklch(0.55 0.18 25) (terracotta for this page only — seasonal campaign)
- Section padding: py-20 (up from py-16 — more breathing room for pricing)
```

This prevents design drift across sessions. When the user comes back and asks for "another page like the last one," read `PRODUCT.md` and `DESIGN.md` first.
