# Responsive — Mobile-First Design

> Mobile-first is not a breakpoint strategy; it is a design philosophy. Start with the smallest screen, then add complexity for larger screens. Never the reverse.

## Mobile-first breakpoints

```css
/* Base = mobile (default, no media query) */
/* Styles here apply to ALL screens, starting from 320px */

/* ≥640px (sm) — large phones, small tablets in portrait */
@media (min-width: 640px) { ... }

/* ≥768px (md) — tablets */
@media (min-width: 768px) { ... }

/* ≥1024px (lg) — small laptops */
@media (min-width: 1024px) { ... }

/* ≥1280px (xl) — desktops */
@media (min-width: 1280px) { ... }

/* ≥1536px (2xl) — large desktops */
@media (min-width: 1536px) { ... }
```

**Tailwind:** `sm:`, `md:`, `lg:`, `xl:`, `2xl:`

**Rule:** Base style is always mobile. Add complexity at larger breakpoints, never remove it.

```css
/* ✅ Good — mobile first */
.grid { grid-template-columns: 1fr; }           /* mobile: 1 column */
@media (min-width: 768px) {
  .grid { grid-template-columns: 2fr 1fr; }     /* tablet: sidebar */
}

/* ❌ Bad — desktop first */
.grid { grid-template-columns: 2fr 1fr; }       /* desktop: sidebar */
@media (max-width: 767px) {
  .grid { grid-template-columns: 1fr; }         /* mobile: 1 column */
}
```

## Common responsive patterns

### Navigation

**Mobile:** Hamburger menu → slide-out drawer
**Tablet:** Hamburger menu or condensed nav
**Desktop:** Full horizontal nav

```tsx
function Nav() {
  return (
    <nav>
      {/* Mobile: hamburger */}
      <button className="md:hidden" onClick={openMenu}>
        <MenuIcon />
      </button>

      {/* Desktop: full nav */}
      <ul className="hidden md:flex gap-6">
        <li><a href="/features">Features</a></li>
        <li><a href="/pricing">Pricing</a></li>
        <li><a href="/docs">Docs</a></li>
      </ul>
    </nav>
  );
}
```

### Grid layouts

```css
/* Mobile: 1 column */
.grid { grid-template-columns: 1fr; gap: 1rem; }

/* Tablet: 2 columns */
@media (min-width: 640px) {
  .grid { grid-template-columns: repeat(2, 1fr); }
}

/* Desktop: 3 columns */
@media (min-width: 1024px) {
  .grid { grid-template-columns: repeat(3, 1fr); gap: 2rem; }
}
```

**Tailwind:** `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 lg:gap-8`

### Typography scaling

```css
/* Mobile: smaller type */
.hero { font-size: 2rem; }           /* 32px */

/* Tablet: medium */
@media (min-width: 768px) {
  .hero { font-size: 3rem; }         /* 48px */
}

/* Desktop: large */
@media (min-width: 1024px) {
  .hero { font-size: 4rem; }         /* 64px */
}
```

**Or with `clamp()` (fluid, no breakpoints):**
```css
.hero { font-size: clamp(2rem, 5vw + 1rem, 4rem); }
```

### Spacing scaling

```css
/* Mobile: tighter spacing */
.section { padding: 2rem 1rem; }     /* py-8 px-4 */

/* Tablet: medium */
@media (min-width: 768px) {
  .section { padding: 3rem 1.5rem; } /* py-12 px-6 */
}

/* Desktop: generous */
@media (min-width: 1024px) {
  .section { padding: 4rem 2rem; }   /* py-16 px-8 */
}
```

**Tailwind:** `py-8 md:py-12 lg:py-16 px-4 md:px-6 lg:px-8`

### Show/hide elements

```css
/* Show only on mobile */
.mobile-only { display: block; }
@media (min-width: 768px) {
  .mobile-only { display: none; }
}

/* Show only on desktop */
.desktop-only { display: none; }
@media (min-width: 768px) {
  .desktop-only { display: block; }
}
```

**Tailwind:** `md:hidden` (mobile only), `hidden md:block` (desktop only)

## Touch targets on mobile

All interactive elements must be at least 44×44px (Apple HIG) or 48×48px (Material) on touch devices:

```css
button, a.button {
  min-height: 44px;
  min-width: 44px;
  padding: 12px 16px;  /* ensures clickable area even with small text */
}
```

For icon-only buttons, the visible icon may be 20px but the clickable area must be 44px:

```css
.icon-button {
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.icon-button svg { width: 20px; height: 20px; }
```

## Safe area insets (notches, home indicators)

```css
.app {
  padding-top: env(safe-area-inset-top);
  padding-bottom: env(safe-area-inset-bottom);
  padding-left: env(safe-area-inset-left);
  padding-right: env(safe-area-inset-right);
}
```

Prevents content from going under notches (iPhone) or home indicators (iPhone X+).

## Viewport meta tag (mandatory)

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
```

- `width=device-width` — use the device's actual width
- `initial-scale=1` — don't zoom on load
- `viewport-fit=cover` — enable safe area insets

## Responsive images

```html
<!-- Responsive with srcset -->
<img
  src="small.jpg"
  srcset="small.jpg 480w, medium.jpg 768w, large.jpg 1024w"
  sizes="(max-width: 600px) 480px, (max-width: 900px) 768px, 1024px"
  alt="..."
/>

<!-- Art direction with picture -->
<picture>
  <source media="(max-width: 600px)" srcset="mobile.jpg" />
  <source media="(min-width: 601px)" srcset="desktop.jpg" />
  <img src="desktop.jpg" alt="..." />
</picture>
```

## Container queries (Baseline 2023+)

For component-level responsiveness (component adapts to its container, not the viewport):

```css
.card-container { container-type: inline-size; }

@container (min-width: 400px) {
  .card { display: grid; grid-template-columns: 1fr 2fr; }
}

@container (max-width: 399px) {
  .card { display: flex; flex-direction: column; }
}
```

Use container queries for components that appear in different contexts (sidebar, main content, modal). Use media queries for page-level layout.

## Responsive anti-patterns

- ❌ Desktop-first media queries (`@media (max-width: ...)`) — forces you to override desktop styles for mobile, which is harder
- ❌ Horizontal scroll on mobile (WCAG 1.4.10 Reflow failure)
- ❌ Text smaller than 14px on mobile
- ❌ Touch targets smaller than 44px on mobile
- ❌ Hover-only interactions (no hover on touch devices — provide tap alternative)
- ❌ Fixed-width elements that don't reflow (`width: 1024px`)
- ❌ `position: fixed` elements that cover content on mobile
- ❌ Modals that don't fit in the viewport on mobile (use bottom sheet instead)
- ❌ Carousels that don't support swipe gestures
- ❌ Pinch-to-zoom disabled (`user-scalable=no` in viewport meta — accessibility violation)
