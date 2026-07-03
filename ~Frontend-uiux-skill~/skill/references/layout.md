# Layout — Spacing, Grid, and Modern CSS

## The 8pt grid

All spacing values are multiples of 8 (or 4 for tight UI):

```
4, 8, 12, 16, 24, 32, 48, 64, 72, 80, 88, 96, 128px
```

Tailwind's default spacing scale already follows this: `1=4px, 2=8px, 3=12px, 4=16px, 5=20px(WARNING: not 8pt), 6=24px, 8=32px, 10=40px, 12=48px, 16=64px, 20=80px, 24=96px`.

**⚠️ Note:** Tailwind's `5` (20px) and `7` (28px) are NOT on the 8pt grid (they're on the 4pt sub-grid). Use them only for tight UI inside dense components, never for section spacing.

## Section spacing

| Element | Spacing |
|---|---|
| Between sections | `py-16` (64px) minimum for marketing; `py-12` (48px) for dashboards |
| Between elements in a section | `space-y-4` (16px) to `space-y-6` (24px) |
| Between heading and body | `mb-4` (16px) |
| Between paragraphs | `mb-4` (16px) or `space-y-4` |
| Inside a card | `p-6` (24px) standard, `p-4` (16px) compact |
| Between button and label | `gap-2` (8px) |
| Between nav items | `gap-6` (24px) to `gap-8` (32px) |

**Vertical rhythm:** Line-heights should be multiples of 8 (16, 24, 32, 40, 48, 56). Keeps text baselines aligned across columns.

## Flexbox vs Grid

| Use case | Use |
|---|---|
| 1D layout (row OR column) | Flexbox (`display: flex`) |
| 2D layout (row AND column) | CSS Grid (`display: grid`) |
| Centering one element | Flexbox (`place-items: center`) |
| Card grid | Grid (`grid-cols-3`) |
| Nav bar | Flexbox (`flex justify-between`) |
| Form layout | Grid (`grid-cols-[auto_1fr]`) |

**Never use Flexbox for 2D layouts.** It works but is fragile (wrapping behavior is unpredictable). Use Grid.

**Never use `position: absolute` for layout** (AP-10). Only for decorative overlays (tooltips, badges, background shapes).

## Container widths

| Content type | Max width | Tailwind |
|---|---|---|
| Text (article body) | 65ch (~520px) | `max-w-prose` |
| Blog post | 768px | `max-w-2xl` |
| Landing page section | 1024px | `max-w-5xl` |
| Dashboard | 1280px | `max-w-7xl` |
| Wide dashboard | 1536px | `max-w-screen-2xl` |
| Full-width hero | 100% | `w-full` |

**Container pattern:**
```html
<div class="mx-auto max-w-5xl px-4 sm:px-6 lg:px-8">
  <!-- content -->
</div>
```

## Modern CSS primitives (all Baseline 2023+)

### Container queries

Component-level responsiveness. Component adapts to its container, not the viewport.

```css
.card-container { container-type: inline-size; }

@container (min-width: 400px) {
  .card { display: grid; grid-template-columns: 1fr 2fr; }
}

@container (max-width: 399px) {
  .card { display: flex; flex-direction: column; }
}
```

Use container queries instead of media queries for component-level layout. Use media queries for page-level layout.

### `:has()` parent selector

Style parent based on children. Baseline 2023+.

```css
/* Style form when it has an error */
form:has(.error) { border-color: var(--error); }

/* Style card when it has an image */
.card:has(img) { padding: 0; }
.card:has(img) .card-body { padding: var(--space-4); }
```

### `subgrid`

Nested grid alignment. Child grids inherit parent grid tracks.

```css
.grid { display: grid; grid-template-columns: repeat(3, 1fr); }
.grid > .card { display: grid; grid-template-columns: subgrid; grid-column: span 3; }
```

### `@layer` cascade layers

Explicit cascade order. No specificity wars.

```css
@layer base, components, utilities;

@layer base {
  /* Reset, body, headings */
}

@layer components {
  .button { /* ... */ }
  .card { /* ... */ }
}

@layer utilities {
  .text-center { text-align: center; }
}
```

Later layers win. `@layer utilities` beats `@layer components` beats `@layer base`.

### Logical properties

Auto-mirrors for RTL languages. Baseline 2022+.

```css
/* ❌ Physical properties (don't auto-mirror) */
padding-left: 16px;
margin-right: 24px;
left: 0;

/* ✅ Logical properties (auto-mirror for RTL) */
padding-inline-start: 16px;
margin-inline-end: 24px;
inset-inline-start: 0;
```

### `scrollbar-gutter: stable`

Prevents layout shift when scrollbar appears/disappears.

```css
.scrollable { scrollbar-gutter: stable; }
```

### `aspect-ratio`

No more padding-bottom hacks for responsive video.

```css
.video { aspect-ratio: 16 / 9; }
.avatar { aspect-ratio: 1; }
```

### `object-fit`

Control how images fill their container.

```css
.avatar img { width: 100%; height: 100%; object-fit: cover; }
.hero img { width: 100%; height: 100%; object-fit: cover; object-position: center; }
```

## Breakpoints (mobile-first)

```css
/* Base = mobile (default, no media query) */
.element { font-size: 1rem; padding: 1rem; }

/* ≥640px (sm) */
@media (min-width: 640px) {
  .element { font-size: 1.125rem; padding: 1.5rem; }
}

/* ≥768px (md) */
@media (min-width: 768px) {
  .element { font-size: 1.25rem; }
}

/* ≥1024px (lg) */
@media (min-width: 1024px) {
  .element { font-size: 1.5rem; }
}

/* ≥1280px (xl) */
@media (min-width: 1280px) {
  .element { font-size: 1.75rem; }
}
```

**Tailwind equivalent:** `text-base sm:text-lg md:text-xl lg:text-2xl xl:text-3xl`

**Rule:** Base style is always mobile. Add complexity at larger breakpoints, never remove it.

## Layout anti-patterns

- ❌ `position: absolute` for non-decorative layout (AP-10)
- ❌ `float` for layout (use Flexbox or Grid)
- ❌ `display: table` for layout (use Grid)
- ❌ Hardcoded widths on flexible containers (`width: 1024px` — use `max-width`)
- ❌ More than 4 breakpoints (complexity grows quadratically)
- ❌ Desktop-first media queries (`@media (max-width: 768px)`)
- ❌ Z-index chaos (use token ladder: z-10, z-20, z-30, z-40, z-50)
- ❌ `overflow: hidden` on body (breaks position: sticky children)
