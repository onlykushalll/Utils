# Motion — Animation and Micro-interactions

> Motion is meaning. Every animation tells the user something — "this is clickable", "this is loading", "this changed". Motion without meaning is decoration; decoration without meaning is noise.

## Duration rules

| Interaction | Duration | Why |
|---|---|---|
| Hover feedback | 100-150ms | Fast; user needs instant feedback |
| Press / active | 100ms | Faster than hover; feels responsive |
| Toggle (switch, checkbox) | 150ms | Snappy but visible |
| Tooltip appear | 150ms | Quick but not jarring |
| Tooltip disappear | 100ms | Faster than appear (less important) |
| Dropdown / popover | 200ms | Standard |
| Modal / dialog open | 200-300ms | Slower; needs to feel deliberate |
| Modal / dialog close | 150-200ms | Faster than open (leaving is quick) |
| Sheet / drawer | 300ms | Slower; larger element |
| Page transition | 300-500ms | Slowest; user is changing context |
| Hero entrance | 400-600ms | Slowest; dramatic |
| Loading skeleton | 1500ms (loop) | Shimmer, not spin |

**Hard rule (Rauno):** Interaction feedback ≤ 200ms. Only page transitions may exceed.

## Easing curves

```css
/* Snappy — UI feedback (hover, press, toggle). Linear/Vercel default. */
--ease-snappy: cubic-bezier(0.2, 0.8, 0.2, 1);

/* Standard — general purpose */
--ease-standard: cubic-bezier(0.4, 0, 0.2, 1);

/* Emphasized — material design style */
--ease-emphasized: cubic-bezier(0.16, 1, 0.3, 1);

/* Decelerate — element entering (dropdown, modal) */
--ease-decelerate: cubic-bezier(0, 0, 0.2, 1);

/* Accelerate — element leaving (modal close) */
--ease-accelerate: cubic-bezier(0.4, 0, 1, 1);

/* Gentle — soft-organic aesthetic */
--ease-gentle: cubic-bezier(0.4, 0, 0.2, 1);

/* Brutalist — stepped */
--ease-brutalist: steps(4, end);
```

**Forbidden:**
- ❌ `linear` — mechanical, robotic. Use only for progress bars and rotating loaders.
- ❌ `ease` (the CSS keyword) — it's actually `cubic-bezier(0.25, 0.1, 0.25, 1)`, slightly different from `ease-out`. Use explicit curves.
- ❌ `ease-in-out` for interaction feedback — too slow at the start.

## Animate only `transform` and `opacity`

```css
/* ❌ Bad — animating layout properties (AP-20) */
.element { transition: width 300ms ease; }
.element { transition: top 200ms ease, left 200ms ease; }

/* ✅ Good — only transform and opacity */
.element { transition: transform 150ms var(--ease-snappy), opacity 150ms var(--ease-snappy); }
```

**Why:** `transform` and `opacity` are compositor-only properties. The browser doesn't re-run layout or paint; it just moves the composited layer. 60fps guaranteed. Animating `width`, `height`, `top`, `left`, `margin`, `padding` causes layout thrash — the browser re-runs layout on every frame.

**For width/height changes:** use `transform: scaleX()` / `scaleY()` with `transform-origin`.
**For position changes:** use `transform: translate()`.
**For margin/padding:** animate `transform` on a child element instead.

## Never `transition: all`

```css
/* ❌ Bad (AP-11) */
.element { transition: all 150ms ease; }

/* ✅ Good — specify exact properties */
.element { transition: transform 150ms var(--ease-snappy), opacity 150ms var(--ease-snappy), background-color 150ms var(--ease-snappy); }
```

## Framer Motion spring presets

```js
// Default — general UI
{ type: "spring", stiffness: 100, damping: 10, mass: 1 }

// Gentle — hover lifts, tooltip pops, small UI feedback
{ type: "spring", stiffness: 100, damping: 20 }

// Stiff — drag end snap-back, layout animations that need to feel "locked"
{ type: "spring", stiffness: 400, damping: 30 }

// Slow — sheet present, page transition, hero entrance
{ type: "spring", stiffness: 50, damping: 20 }

// Wobbly — playful, NEVER in enterprise SaaS
{ type: "spring", stiffness: 200, damping: 10 }
```

**When using `transition={{ type: "spring", ... }}`:** omit `duration` — springs settle based on physics, not time. If you need a duration-based spring: `transition={{ type: "spring", stiffness: 100, damping: 20, duration: 0.4 }}`.

## Micro-interactions

### Hover lift
```css
.card { transition: transform 150ms var(--ease-snappy), box-shadow 150ms var(--ease-snappy); }
.card:hover { transform: translateY(-2px); box-shadow: var(--shadow-medium); }
```

### Press scale
```css
.button { transition: transform 100ms var(--ease-snappy); }
.button:active { transform: scale(0.98); }
```

### Focus ring (visible only for keyboard)
```css
.button:focus { outline: none; }
.button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
```

### Loading skeleton (not spinner)
For >500ms operations:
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

### Entrance animation (subtle)
```css
@keyframes fadeInUp {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}
.element { animation: fadeInUp 300ms var(--ease-decelerate); }
```

### Stagger (for lists)
```css
.list-item { animation: fadeInUp 300ms var(--ease-decelerate) backwards; }
.list-item:nth-child(1) { animation-delay: 0ms; }
.list-item:nth-child(2) { animation-delay: 50ms; }
.list-item:nth-child(3) { animation-delay: 100ms; }
.list-item:nth-child(4) { animation-delay: 150ms; }
.list-item:nth-child(5) { animation-delay: 200ms; }
/* Max 5 items staggered; beyond that, no delay (feels slow) */
```

## View Transitions API (Baseline 2024+)

For SPA route transitions:

```js
// On route change
document.startViewTransition(() => {
  // Update the DOM
  updateContent();
});
```

```css
::view-transition-old(root) { animation: fadeOut 200ms var(--ease-accelerate); }
::view-transition-new(root) { animation: fadeIn 200ms var(--ease-decelerate); }
```

Falls back gracefully in unsupported browsers (no transition, just instant update).

## `prefers-reduced-motion` (MANDATORY)

Every animation must ship with a reduced-motion fallback:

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

**Why:** Users with vestibular disorders can experience nausea, dizziness, or seizures from unexpected motion. WCAG 2.3.3. This is non-optional (AP-14).

## Motion anti-patterns

- ❌ `transition: all` (AP-11)
- ❌ Animating `width`, `height`, `top`, `left`, `margin`, `padding` (AP-20)
- ❌ Animations without `prefers-reduced-motion` (AP-14)
- ❌ `linear` easing for interaction feedback
- ❌ Duration > 200ms for interaction feedback
- ❌ More than 1 entrance animation per page (overwhelming)
- ❌ Stagger on > 5 items (feels slow)
- ❌ Spinners for > 500ms operations (use skeleton)
- ❌ Parallax scrolling (performance + accessibility)
- ❌ Auto-playing video (accessibility + annoyance)
- ❌ Count-up animations for stats (gimmicky; just show the number)
