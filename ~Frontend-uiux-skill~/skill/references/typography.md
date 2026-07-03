# Typography — The Type System

> Typography is the single highest-leverage design variable. A page with good typography and bad color is usable; a page with bad typography and good color is not.

## Modular scale ratios

Never use arbitrary font sizes. Use a modular scale (geometric ratio):

| Ratio | Name | Use case |
|---|---|---|
| 1.125 | Minor third | Dense UI, dashboards, admin tools |
| 1.200 | Minor third (alt) | Bento-modern, product showcases |
| 1.250 | Major third | Default for most UI, Swiss minimal |
| 1.333 | Perfect fourth | Editorial, content sites, dramatic |
| 1.414 | Augmented fourth | Display, large hero |
| 1.500 | Perfect fifth | Very dramatic, brutalist hero |

**Formula:** `size_n = base * ratio^n`

Example (base 16px, ratio 1.250):
- 16px (base) → 20px → 25px → 31.25px → 39px → 49px → 61px → 76px

Round to integers in CSS: `16, 20, 25, 31, 39, 49, 61, 76`.

## Line-height

| Element | Line-height | Why |
|---|---|---|
| Body text | 1.5 - 1.7 | Comfortable reading; 1.5 is WCAG minimum |
| Headings (h1-h3) | 1.15 - 1.2 | Tighter for visual weight |
| Display / hero | 1.0 - 1.1 | Tightest; large text needs less leading |
| Long-form reading (articles) | 1.7 - 1.8 | Optimized for reading flow |
| CJK text | +0.1 - 0.2 | CJK characters are taller than Latin |

**Quick reference:** 10pt → 14pt min / 18pt rec. 14pt → 20pt min / 22pt rec. 36pt → 50pt min / 54pt rec.

## Letter-spacing

| Element | Letter-spacing | Why |
|---|---|---|
| Large display (>32px) | -0.02em to -0.04em | Tight; large letters have too much air by default |
| Body text (14-18px) | 0 (normal) | Default is correct |
| Small text (12-13px) | 0.01em to 0.02em | Slight opening aids legibility |
| Kickers / eyebrows (uppercase) | 0.05em to 0.15em | Wide; uppercase needs air |
| Buttons / labels (uppercase) | 0.05em | Slight wide |
| Mono code | 0 | Default |

## Font choices

### Sans-serif (body + UI)
- **Geist** (Vercel) — default for SaaS / dev tools. Designed for UI. Variable font.
- **Inter** — general-purpose. The AI default (use only with justification).
- **SF Pro** — Apple platforms. Use `-apple-system, BlinkMacSystemFont` fallback.
- **Roboto Flex** — Material Design. Variable font.
- **Nunito** / **Quicksand** — soft-organic, rounded.
- **Space Grotesk** — brutalist / modern grotesque.

### Serif (headlines + editorial)
- **Playfair Display** — editorial, high-contrast, dramatic.
- **Fraunces** — modern serif, variable, soft.
- **Source Serif** — neutral, readable.
- **Noto Serif** — CJK fallback.

### Monospace
- **Geist Mono** — matches Geist.
- **JetBrains Mono** — code blocks, technical UI.
- **IBM Plex Mono** — brutalist, technical.

### CJK
- **Noto Sans** (variable) — universal CJK.
- **Noto Serif** — CJK serif.

## Variable fonts (preferred)

Use variable fonts when available. One file, all weights, no FOUT between weights.

```css
/* Geist Variable */
@font-face {
  font-family: 'Geist';
  src: url('Geist-Variable.woff2') format('woff2-variations');
  font-weight: 100 900;
  font-display: swap;
}

/* Use with font-variation-settings for fine control */
.h1 { font-variation-settings: 'wght' 700, 'opsz' 48; }
```

## Fluid type with `clamp()`

For hero sizes, use `clamp(min, preferred, max)` to scale fluidly with viewport:

```css
.hero-title {
  font-size: clamp(2rem, 5vw + 1rem, 4rem);
  /* Min: 32px (mobile), Max: 64px (desktop), Preferred: 5vw + 1rem */
}
```

**Formula:** `clamp(min, preferred, max)` where preferred = `Nvw + Mrem` (N and M tuned so it hits min at mobile and max at desktop).

## `text-wrap` properties (Baseline 2023+)

```css
h1, h2, h3 { text-wrap: balance; }  /* Prevents bad ragged line breaks in headlines */
p { text-wrap: pretty; }             /* Prevents orphans in paragraphs */
```

`balance` distributes text evenly across lines. `pretty` prevents the last line from being a single word. Both are Baseline 2023+ and need no polyfill.

## `field-sizing: content` (Baseline 2024+)

Auto-grows textareas with content. No more `rows="3"` guessing.

```css
textarea { field-sizing: content; min-height: 2lh; max-height: 50lh; }
```

## Weight scale

Use at most 3 weights per page:

| Weight | Name | Use |
|---|---|---|
| 300 | Light | Large display, editorial subtitles |
| 400 | Regular | Body text (default) |
| 500 | Medium | Semi-emphasis, buttons, labels |
| 600 | Semibold | Subheadings, nav |
| 700 | Bold | Headings, emphasis |
| 800 | Extrabold | Display headlines |
| 900 | Black | Hero text, stat numbers |

**Common pairings:**
- Swiss Minimal: 400 (body) + 500 (UI) + 700 (headings)
- Editorial: 400 (body) + 700 (headings) + 400 italic (captions)
- Brutalist: 400 (body) + 900 (hero) — only 2 weights
- Soft-Organic: 400 (body) + 600 (headings) + 700 (CTA)

## Typography anti-patterns

- ❌ More than 3 font families on one page
- ❌ More than 4 weights on one page
- ❌ Body text smaller than 14px (accessibility)
- ❌ Line-height < 1.4 for body (cramped)
- ❌ Justified text on web (causes rivers of whitespace)
- ❌ Underline for emphasis (use italic or bold; underlines = links)
- ❌ All-caps for body text (hard to read; only for labels/kickers)
- ❌ Default `font-family: 'Inter'` without justification (AP-02)
