# Color — The Palette System

## 60-30-10 rule

Every palette follows this distribution:

| Proportion | Role | Example |
|---|---|---|
| 60% | Dominant (background) | `--bg` |
| 30% | Secondary (surfaces, nav) | `--surface`, `--surface-2` |
| 10% | Accent (CTAs, links, highlights) | `--accent` |

**Why:** A page with 5 colors at 20% each has no hierarchy. The eye doesn't know where to look. 60-30-10 creates instant visual structure.

## OKLCH over HSL/RGB

Use OKLCH for all custom properties. Why:

1. **Perceptual lightness:** OKLCH lightness (L) is perceptually uniform. `oklch(0.5 0 0)` looks the same brightness regardless of hue. HSL lightness is not — `hsl(0 0% 50%)` (gray) looks brighter than `hsl(240 100% 50%)` (blue) at the same "lightness."
2. **P3 wide-gamut:** OKLCH can express colors outside sRGB (P3, Rec2020). HSL and RGB are sRGB-only.
3. **CSS Color 5 syntax:** `oklch(from var(--accent) calc(l + 0.1) c h)` for tints/shades. No manual calculation.
4. **Predictable tints/shades:** Adjusting L in OKLCH produces perceptually-even tints. Adjusting HSL lightness does not.

```css
:root {
  --accent: oklch(0.55 0.15 250);
  --accent-hover: oklch(0.50 0.15 250);           /* darker */
  --accent-light: color-mix(in oklch, var(--accent) 80%, white);  /* tint */
  --accent-dark: color-mix(in oklch, var(--accent) 80%, black);   /* shade */
}
```

## 12-step color scales (Radix convention)

Every brand color gets a 12-step scale:

| Step | Use | Lightness (OKLCH L) |
|---|---|---|
| 1 | App background tint | 0.99 |
| 2 | Subtle background | 0.97 |
| 3 | UI element background | 0.95 |
| 4 | UI element background (hover) | 0.92 |
| 5 | UI element background (solid) | 0.89 |
| 6 | UI element border (subtle) | 0.86 |
| 7 | UI element border (strong) | 0.75 |
| 8 | UI element border (heavy) | 0.65 |
| 9 | Solid background (low-contrast text) | 0.55 |
| 10 | Solid background (hover) | 0.50 |
| 11 | Low-contrast text | 0.40 |
| 12 | High-contrast text (on solid) | 0.20 |

Example for blue accent (`h=250`):
```css
--blue-1: oklch(0.99 0.01 250);
--blue-2: oklch(0.97 0.02 250);
--blue-3: oklch(0.95 0.03 250);
--blue-4: oklch(0.92 0.04 250);
--blue-5: oklch(0.89 0.05 250);
--blue-6: oklch(0.86 0.06 250);
--blue-7: oklch(0.75 0.10 250);
--blue-8: oklch(0.65 0.13 250);
--blue-9: oklch(0.55 0.15 250);   /* base solid */
--blue-10: oklch(0.50 0.15 250);  /* hover */
--blue-11: oklch(0.40 0.12 250);  /* text on tint */
--blue-12: oklch(0.20 0.05 250);  /* text on solid */
```

## Contrast targets

| Element | Minimum (AA) | Enhanced (AAA) |
|---|---|---|
| Body text (<18px) | 4.5:1 | 7:1 |
| Large text (≥18px or ≥14px bold) | 3:1 | 4.5:1 |
| UI components (borders, icons) | 3:1 | — |
| Placeholder text | 4.5:1 | (often forgotten) |
| Disabled text | — | (no minimum, but must be visible) |
| Focus indicator | 3:1 against adjacent colors | — |

**Verify:** Run `scripts/check-contrast.py --css <file>` on every generated CSS.

## Dark mode

### Off-black, not pure black

```css
/* Light mode */
:root {
  --bg: oklch(0.98 0 0);        /* off-white */
  --text: oklch(0.15 0 0);      /* off-black */
}

/* Dark mode */
@media (prefers-color-scheme: dark) {
  :root {
    --bg: oklch(0.15 0 0);      /* off-black, NOT #000 */
    --text: oklch(0.95 0 0);    /* off-white, NOT #fff */
  }
}
```

**Why not #000?** Pure black creates a halation effect on OLED screens (white text glows into the black). Looks harsh. Apple, Linear, Vercel all use off-black.

### Inset-shadow border technique (Rauno)

In dark mode, `border: 1px solid var(--border)` looks "incised" (carved into the surface). Replace with inset shadow:

```css
/* Light mode — border is fine */
.card { border: 1px solid var(--border); }

/* Dark mode — use inset shadow instead */
@media (prefers-color-scheme: dark) {
  .card {
    border: none;
    box-shadow: inset 0 0 0 1px hsla(0,0%,100%, .08);
  }
}
```

Reads as "elevated" instead of "incised." This single rule differentiates premium dark mode from generic AI dark mode.

### Dark mode color adjustments

- **Backgrounds:** Slightly desaturate. `oklch(0.15 0 0)` not `oklch(0.15 0.02 250)`.
- **Text:** Slightly off-white. `oklch(0.95 0 0)` not pure white.
- **Accents:** Lighten by 5-10% (dark backgrounds need brighter accents for contrast). `oklch(0.60 0.15 250)` (light) → `oklch(0.65 0.15 250)` (dark).
- **Shadows:** Reduce opacity. `rgba(0,0,0,.12)` (light) → `rgba(0,0,0,.30)` (dark, but barely visible on dark bg — use border/inset-shadow instead).
- **Borders:** Use `hsla(0,0%,100%, .08)` (white at 8% opacity) not gray.

## Semantic tokens (not raw colors)

Never reference raw colors in component code. Use semantic tokens:

```css
/* ❌ Bad — raw color in component */
.button { background: oklch(0.55 0.15 250); color: white; }

/* ✅ Good — semantic token */
.button { background: var(--accent); color: var(--accent-foreground); }
```

**3-tier token architecture:**

1. **Primitive tokens** — raw OKLCH values. Defined once in `:root`.
   ```css
   --blue-9: oklch(0.55 0.15 250);
   ```

2. **Semantic tokens** — meaning-based. Map to primitives. Change between light/dark.
   ```css
   :root {
     --accent: var(--blue-9);
     --accent-foreground: var(--blue-12);
   }
   ```

3. **Component tokens** — component-specific. Map to semantic.
   ```css
   .button {
     --button-bg: var(--accent);
     --button-fg: var(--accent-foreground);
     background: var(--button-bg);
     color: var(--button-fg);
   }
   ```

This lets you re-theme by changing semantic tokens, not editing every component.

## `color-mix()` for tints/shades (Baseline 2023+)

```css
/* Tint (lighter) */
--accent-light: color-mix(in oklch, var(--accent) 80%, white);

/* Shade (darker) */
--accent-dark: color-mix(in oklch, var(--accent) 80%, black);

/* Transparent */
--accent-50: color-mix(in oklch, var(--accent) 50%, transparent);
```

No more manual HSL calculation. `color-mix()` is Baseline 2023+.

## Forbidden color patterns

- ❌ `bg-indigo-600`, `text-purple-500` (raw Tailwind defaults — AP-01)
- ❌ Gradients on text (AP-07)
- ❌ Pure `#000` / `#fff` backgrounds (AP-18)
- ❌ More than 3 hue families on one page (violates 60-30-10)
- ❌ Rainbow color schemes (use a single-family palette)
- ❌ Color as the only signal (WCAG 1.4.1 — always add text/shape)
- ❌ High-saturation large fills (use for small accents only)

## Color psychology (for Design Read inference)

| Hue | OKLCH h value | Psychology | Use |
|---|---|---|---|
| Blue | 240-260 | Trust, calm, professional | SaaS, finance, tech |
| Green | 140-160 | Growth, health, success | Fintech, wellness, confirmations |
| Yellow | 80-100 | Energy, warmth, caution | Highlights, warnings |
| Orange | 50-70 | Enthusiasm, creativity | Consumer, marketing |
| Red | 20-40 | Urgency, passion, error | Errors, sales, alerts |
| Purple | 280-300 | Luxury, creativity, spiritual | Premium, creative |
| Pink | 350-360 | Playful, feminine, modern | Consumer, beauty |
| Cyan | 180-200 | Fresh, technical, modern | Dev tools, data |

When the user doesn't specify a brand color, infer from industry:
- SaaS/dev tools → blue (trust)
- Finance/fintech → green or blue (growth/trust)
- Health/wellness → green or teal (health)
- Creative/agency → orange or purple (creativity)
- Consumer/lifestyle → coral or pink (warmth)
- Enterprise/legal → navy or gray (authority)
