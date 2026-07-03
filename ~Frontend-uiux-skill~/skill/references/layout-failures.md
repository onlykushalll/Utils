# Layout Failures — The Idiotic Mistakes AI Makes

> This file catalogs the most common, most idiotic layout mistakes AI makes when generating UI. These are not aesthetic preferences — they are **broken CSS** that causes overlap, clipping, misalignment, and unusable interfaces. Every one of these has a deterministic fix.

The critic refuses to ship if ANY of these appear. The `validate-output.py` script catches the mechanically-detectable ones.

## Table of Contents
1. Positioning Disasters (the #1 cause of overlap)
2. Sizing Failures (fixed widths, missing max-width)
3. Overflow & Clipping
4. Stacking Context Confusion (z-index hell)
5. Spacing Chaos
6. Flexbox/Grid Misuse
7. Alignment Failures
8. Responsive Disasters
9. Form & Input Failures
10. Modal/Dialog Failures
11. Image & Media Failures
12. Specificity & Cascade Confusion

---

## 1. Positioning Disasters (the #1 cause of overlap)

### LF-01: `position: absolute` for primary layout

**The idiotic mistake:** Using `position: absolute` to position content elements (headlines, buttons, cards, sections) instead of Flexbox or Grid.

**What happens:** Elements overlap because they're all positioned absolutely relative to the nearest positioned ancestor (often the wrong one). They don't respect each other's dimensions. On resize, everything collides.

**The fix:** Use Flexbox for 1D layouts, CSS Grid for 2D layouts. Reserve `position: absolute` ONLY for decorative overlays (tooltips, badges, background shapes) that should not affect document flow.

```css
/* ❌ Idiotic */
.hero { position: relative; height: 500px; }
.hero h1 { position: absolute; top: 50px; left: 50px; }
.hero p { position: absolute; top: 150px; left: 50px; }
.hero button { position: absolute; top: 250px; left: 50px; }
/* On mobile, these overlap */

/* ✅ Correct */
.hero { display: flex; flex-direction: column; gap: 1rem; padding: 4rem 2rem; }
/* Elements flow naturally, no overlap possible */
```

**Detector:** `validate-output.py` flags `position: absolute` on elements containing text or interactive content.

---

### LF-02: Absolute centering without parent `position: relative`

**The idiotic mistake:** `position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);` on an element whose parent is NOT `position: relative`. The element positions relative to the viewport or a distant ancestor, flying off to a random location.

**The fix:** Either set parent `position: relative`, or (better) use Flexbox centering:

```css
/* ❌ Idiotic (depends on parent being positioned) */
.parent { /* no position set */ }
.child { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); }

/* ✅ Correct (Flexbox — no positioning needed) */
.parent { display: flex; align-items: center; justify-content: center; min-height: 100vh; }

/* ✅ Also correct (Grid) */
.parent { display: grid; place-items: center; min-height: 100vh; }
```

---

### LF-03: `float` for layout

**The idiotic mistake:** Using `float: left` / `float: right` to create multi-column layouts. This is 2008-era CSS. It causes clearfix hell, text wrapping issues, and vertical collapse of the parent.

**The fix:** Use Flexbox or Grid. `float` is now ONLY for its intended purpose: wrapping text around an image.

```css
/* ❌ Idiotic */
.sidebar { float: left; width: 25%; }
.main { float: left; width: 75%; }
/* Parent collapses, clearfix needed, fragile */

/* ✅ Correct */
.layout { display: grid; grid-template-columns: 25% 1fr; }
/* Clean, no collapse, responsive-friendly */
```

---

### LF-04: `display: table` for layout

**The idiotic mistake:** Using `display: table`, `display: table-cell` to create equal-height columns. This is 2010-era CSS. It's fragile and semantically wrong.

**The fix:** Use Flexbox (`align-items: stretch` is default) or Grid — both give equal-height columns natively.

```css
/* ❌ Idiotic */
.row { display: table; width: 100%; }
.col { display: table-cell; }

/* ✅ Correct */
.row { display: flex; }
.col { flex: 1; }  /* equal width, equal height automatically */
```

---

### LF-05: `position: fixed` without viewport awareness

**The idiotic mistake:** `position: fixed` elements (sticky headers, banners) that cover content or get cut off on mobile.

**The fix:** 
- Sticky headers: add `padding-top` to body equal to header height, OR use `position: sticky` (better).
- Fixed banners: ensure they don't overlap critical content. Use `scroll-padding-top` for anchor links.
- On mobile: test that fixed elements don't cover the viewport.

```css
/* ❌ Idiotic — covers content */
.header { position: fixed; top: 0; height: 60px; width: 100%; }
/* Body content hidden under header */

/* ✅ Correct — sticky (doesn't cover, scrolls naturally) */
.header { position: sticky; top: 0; height: 60px; z-index: 50; }
/* Or, if fixed: offset body */
body { padding-top: 60px; }
```

---

## 2. Sizing Failures

### LF-06: Fixed pixel widths on everything

**The idiotic mistake:** `width: 1200px` on a container. On any screen narrower than 1200px, it causes horizontal scroll.

**The fix:** Use `max-width` instead of `width`. The element shrinks on small screens, expands on large screens, up to the max.

```css
/* ❌ Idiotic */
.container { width: 1200px; margin: 0 auto; }
/* Horizontal scroll on tablet/mobile */

/* ✅ Correct */
.container { max-width: 1200px; margin: 0 auto; padding: 0 1rem; }
/* Shrinks on mobile, 1200px max on desktop */
```

---

### LF-07: No `max-width` on text containers

**The idiotic mistake:** Text spans the full width of a 1440px container. Lines are 200+ characters long. Unreadable.

**The fix:** Cap text width at 65-75 characters (`max-width: 65ch`) for reading, or 680px for general content.

```css
/* ❌ Idiotic */
.article { width: 100%; }  /* 1440px wide text — unreadable */

/* ✅ Correct */
.article { max-width: 65ch; margin: 0 auto; }  /* ~520px, optimal reading width */
```

---

### LF-08: `width: 100%` + `padding` without `box-sizing: border-box`

**The idiotic mistake:** An input with `width: 100%; padding: 12px;` overflows its container because the default `box-sizing: content-box` adds padding OUTSIDE the width.

**The fix:** Set `box-sizing: border-box` globally (modern reset) so padding is included in the width.

```css
/* ❌ Idiotic — overflows */
* { box-sizing: content-box; }  /* default */
.input { width: 100%; padding: 12px; }
/* Actual width = 100% + 24px → horizontal scroll */

/* ✅ Correct — global reset */
*, *::before, *::after { box-sizing: border-box; }
.input { width: 100%; padding: 12px; }
/* Actual width = 100% (padding included) */
```

**Mandatory:** Every generated CSS file must start with the box-sizing reset.

---

### LF-09: No `min-width: 0` on flex children

**The idiotic mistake:** Flex children with long content (URLs, code, long words) push the flex container wider than its parent, breaking the layout. This is the most confusing flexbox bug.

**The fix:** Add `min-width: 0` (or `min-height: 0` for column) to flex children that contain long content.

```css
/* ❌ Idiotic — long content breaks layout */
.row { display: flex; }
.row > .child { flex: 1; }
/* If .child has a long URL, it pushes .row wider than viewport */

/* ✅ Correct */
.row { display: flex; }
.row > .child { flex: 1; min-width: 0; overflow-wrap: break-word; }
/* Long content wraps, layout stays intact */
```

---

### LF-10: Fixed heights on variable content

**The idiotic mistake:** `height: 200px` on a card containing variable-length text. Long text gets clipped; short text leaves empty space.

**The fix:** Use `min-height` instead of `height`. Let content determine the actual height.

```css
/* ❌ Idiotic — clips content */
.card { height: 200px; overflow: hidden; }
/* Long titles get cut off */

/* ✅ Correct */
.card { min-height: 200px; }
/* Grows with content, minimum 200px */
```

---

### LF-11: Images without `max-width: 100%`

**The idiotic mistake:** `<img src="big.jpg">` with no width constraint. The image renders at its natural size (e.g., 4000px wide), overflowing the container and causing horizontal scroll.

**The fix:** Global image reset: `img { max-width: 100%; height: auto; }`.

```css
/* ❌ Idiotic */
img { /* nothing */ }
/* 4000px wide image overflows */

/* ✅ Correct — global reset */
img { max-width: 100%; height: auto; display: block; }
```

---

### LF-12: No `aspect-ratio` on media containers

**The idiotic mistake:** A video or image placeholder with no dimensions. When the media loads, the layout jumps (Cumulative Layout Shift — CLS).

**The fix:** Use `aspect-ratio` to reserve space before the media loads.

```css
/* ❌ Idiotic — layout shift on load */
.video-container { /* nothing */ }
.video-container video { width: 100%; }
/* Page jumps when video loads */

/* ✅ Correct */
.video-container { aspect-ratio: 16 / 9; }
.video-container video { width: 100%; height: 100%; object-fit: cover; }
```

---

## 3. Overflow & Clipping

### LF-13: `overflow: hidden` on body

**The idiotic mistake:** `body { overflow: hidden; }` to hide horizontal scroll. This also kills `position: sticky` anywhere in the page.

**The fix:** Don't hide overflow on body. Fix the actual cause of horizontal overflow (usually a fixed-width element or an element extending beyond viewport).

```css
/* ❌ Idiotic — kills sticky */
body { overflow-x: hidden; }
.nav { position: sticky; top: 0; }  /* doesn't work! */

/* ✅ Correct — find and fix the overflow source */
/* Inspect with: * { outline: 1px solid red; } to find the wide element */
.wide-element { max-width: 100%; }
```

---

### LF-14: Long text without `overflow-wrap`

**The idiotic mistake:** Long URLs, code snippets, or unbroken strings push the container wider, breaking layout.

**The fix:** Add `overflow-wrap: break-word` (or `word-break: break-word`) to any container that might hold long text.

```css
/* ❌ Idiotic */
.url-display { /* nothing */ }
/* Long URL: https://example.com/very/long/url/that/goes/on/forever → breaks layout */

/* ✅ Correct */
.url-display { overflow-wrap: break-word; word-break: break-word; }
```

---

### LF-15: Modals without viewport constraints

**The idiotic mistake:** A modal with `max-height: none` and content taller than the viewport. The close button is off-screen, the user can't scroll, the modal is unusable.

**The fix:** Cap modal height at 90vh, make the body scrollable.

```css
/* ❌ Idiotic — unusable on mobile */
.modal { position: fixed; inset: 0; }
.modal-content { /* no height constraint */ }
/* Long content → close button off-screen */

/* ✅ Correct */
.modal-content {
  max-height: 90vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}
.modal-body { flex: 1; overflow-y: auto; }
.modal-header, .modal-footer { flex-shrink: 0; }
```

---

### LF-16: Nested scroll containers

**The idiotic mistake:** A scrollable element inside another scrollable element. On mobile, the user can't tell which one scrolls. Wheel events behave unpredictably.

**The fix:** Avoid nested scroll containers. If necessary, use `overscroll-behavior: contain` on the inner one to prevent scroll chaining.

```css
/* ❌ Idiotic — confusing scroll */
.outer { overflow-y: auto; height: 500px; }
.inner { overflow-y: auto; height: 300px; }
/* User scrolls inner, hits bottom, outer starts scrolling — confusing */

/* ✅ Correct — flatten, or contain overscroll */
.outer { overflow-y: auto; }
.inner { overflow-y: auto; overscroll-behavior: contain; }
```

---

## 4. Stacking Context Confusion (z-index hell)

### LF-17: `z-index: 9999` escalation

**The idiotic mistake:** Instead of understanding stacking contexts, the developer just escalates z-index: 999, 9999, 99999, 2147483647. Nothing works predictably.

**The fix:** Use a z-index token ladder. Understand that z-index only works within the same stacking context.

```css
/* ❌ Idiotic */
.tooltip { z-index: 9999; }
.modal { z-index: 99999; }
.dropdown { z-index: 999; }
/* Confusing, unpredictable */

/* ✅ Correct — token ladder */
:root {
  --z-base: 0;
  --z-dropdown: 10;
  --z-sticky: 20;
  --z-overlay: 30;
  --z-modal: 40;
  --z-toast: 50;
}
.tooltip { z-index: var(--z-dropdown); }
.modal { z-index: var(--z-modal); }
```

---

### LF-18: `transform` creating unexpected stacking contexts

**The idiotic mistake:** A child element has `z-index: 9999` but appears BEHIND a sibling, because an ancestor has `transform: translateX(0)` which creates a new stacking context.

**The fix:** Understand that these properties create new stacking contexts:
- `transform` (anything other than `none`)
- `filter` (anything other than `none`)
- `opacity` (less than 1)
- `position: fixed` or `position: sticky`
- `will-change: transform`
- `isolation: isolate`

If a child's z-index isn't working, check ancestors for these properties.

```css
/* ❌ Idiotic — z-index doesn't work as expected */
.parent { transform: translateY(0); }  /* creates stacking context */
.child { z-index: 9999; }  /* only works within .parent's context */
.sibling { z-index: 1; }  /* appears ABOVE .child if .parent is behind */

/* ✅ Correct — remove unnecessary transform, or use isolation */
.parent { /* no transform */ }
.child { z-index: 9999; }  /* works against all siblings */
```

---

### LF-19: `position: sticky` not working

**The idiotic mistake:** `position: sticky; top: 0;` on a header, but it doesn't stick. The most common cause: an ancestor has `overflow: hidden` (or `overflow: auto`), which breaks sticky.

**The fix:** Check all ancestors for `overflow: hidden/auto/scroll`. Either remove it, or set `overflow: visible`.

```css
/* ❌ Idiotic — sticky broken */
body { overflow-x: hidden; }  /* breaks sticky */
.nav { position: sticky; top: 0; }  /* doesn't stick! */

/* ✅ Correct */
body { /* no overflow */ }
.nav { position: sticky; top: 0; }
```

**Debug recipe:** If sticky doesn't work, walk up the DOM and check each ancestor's `overflow`. One of them is hiding it.

---

## 5. Spacing Chaos

### LF-20: Arbitrary margin/padding values

**The idiotic mistake:** `margin: 7px`, `padding: 13px`, `margin-top: 22px` — random values with no rhythm.

**The fix:** Use the 8pt grid: 4, 8, 12, 16, 24, 32, 48, 64, 88px. Every spacing value is a multiple of 8 (or 4 for tight UI).

```css
/* ❌ Idiotic */
.card { padding: 13px 7px; margin: 22px 0; }

/* ✅ Correct */
.card { padding: 12px 8px; margin: 24px 0; }
```

---

### LF-21: Using `margin` for flex/grid spacing

**The idiotic mistake:** Adding `margin-right` to every flex child instead of using `gap`. Margins collapse, are harder to override, and don't handle wrapping.

**The fix:** Use `gap` on the flex/grid container.

```css
/* ❌ Idiotic */
.row { display: flex; }
.row > * { margin-right: 16px; }
.row > *:last-child { margin-right: 0; }  /* extra rule needed */

/* ✅ Correct */
.row { display: flex; gap: 16px; }
/* Cleaner, handles wrapping, no last-child override */
```

---

### LF-22: `margin: 0 auto` on flex children

**The idiotic mistake:** Trying to center a flex child with `margin: 0 auto` instead of using `justify-content: center` on the parent. Sometimes works, often confusing.

**The fix:** Center via the parent's `justify-content` (flex) or `justify-items` (grid).

```css
/* ❌ Idiotic */
.row { display: flex; }
.row > .child { margin: 0 auto; }  /* works but confusing */

/* ✅ Correct */
.row { display: flex; justify-content: center; }
.row > .child { /* no margin needed */ }
```

---

### LF-23: Vertical margin collapsing

**The idiotic mistake:** Two stacked elements with `margin-bottom: 20px` and `margin-top: 20px` — they don't have 40px between them, they have 20px (margins collapse vertically). The developer is confused why spacing is wrong.

**The fix:** Understand margin collapsing. Vertical margins between block elements collapse to the larger one. Use `gap` (Flexbox/Grid) or `padding` to avoid it.

```css
/* ❌ Idiotic — margins collapse */
.section { margin-bottom: 32px; }
.next-section { margin-top: 32px; }
/* Actual gap: 32px, not 64px */

/* ✅ Correct — use gap or padding */
.container { display: flex; flex-direction: column; gap: 64px; }
.section { /* no margin */ }
.next-section { /* no margin */ }
```

---

## 6. Flexbox/Grid Misuse

### LF-24: Using Flexbox for 2D layouts

**The idiotic mistake:** Using nested Flexbox (flex row of flex columns) to create a grid. It works but is fragile — wrapping behavior is unpredictable, alignment across rows is hard.

**The fix:** Use CSS Grid for 2D layouts.

```css
/* ❌ Idiotic — fragile */
.grid { display: flex; flex-wrap: wrap; }
.grid > * { width: 33%; }  /* doesn't account for gap */

/* ✅ Correct */
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
```

---

### LF-25: `flex: 1` without `min-width: 0`

**The idiotic mistake:** See LF-09. The most common flexbox bug. `flex: 1` doesn't prevent the child from growing beyond its container if content is long.

**The fix:** Always add `min-width: 0` to flex children with `flex: 1`.

```css
/* ❌ Idiotic */
.row { display: flex; }
.row > * { flex: 1; }  /* long content breaks layout */

/* ✅ Correct */
.row { display: flex; gap: 16px; }
.row > * { flex: 1; min-width: 0; }
```

---

### LF-26: Wrong `align-items` / `justify-content`

**The idiotic mistake:** Confusing the two. `justify-content` is the main axis (row direction = horizontal), `align-items` is the cross axis (row direction = vertical). Getting them backwards is the #1 flexbox mistake.

**The fix:** Remember: **justify = main, align = cross**. For `flex-direction: row`, justify = horizontal, align = vertical. For `flex-direction: column`, they swap.

```css
/* ❌ Idiotic — centered wrong */
.row { display: flex; justify-content: center; align-items: center; }
/* Wait, which one is horizontal? Confusing. */

/* ✅ Correct — think main vs cross */
.row { display: flex; flex-direction: row; }
/* justify-content = horizontal (main axis) */
/* align-items = vertical (cross axis) */
.row { justify-content: center; align-items: center; }  /* both centered */
```

---

### LF-27: `flex: 1` vs `flex-grow: 1` vs `flex: 1 1 0`

**The idiotic mistake:** Using `flex: 1` and expecting it to mean "grow to fill". Actually `flex: 1` = `flex: 1 1 0%` (grow, shrink, basis 0). The basis 0 means the element starts at 0 width and grows — items of different content get equal widths.

**The fix:** Understand the shorthand:
- `flex: 1` = `1 1 0%` — equal distribution regardless of content
- `flex: auto` = `1 1 auto` — respects content size, grows to fill
- `flex: none` = `0 0 auto` — fixed at content size, no grow/shrink

```css
/* For equal-width columns */
.row > * { flex: 1; min-width: 0; }

/* For content-sized columns that grow */
.row > * { flex: auto; }

/* For fixed-width column */
.sidebar { flex: none; width: 240px; }
```

---

## 7. Alignment Failures

### LF-28: Vertically centering with `line-height`

**The idiotic mistake:** Setting `line-height` equal to the element height to vertically center text. Only works for single-line text, breaks for multi-line.

**The fix:** Use Flexbox for vertical centering.

```css
/* ❌ Idiotic — breaks for multi-line */
.button { height: 40px; line-height: 40px; }
/* Multi-line button text overflows */

/* ✅ Correct */
.button { height: 40px; display: flex; align-items: center; justify-content: center; padding: 0 16px; }
```

---

### LF-29: `vertical-align: middle` on non-table elements

**The idiotic mistake:** `vertical-align: middle` on a div, expecting it to vertically center content. It only works on `inline` or `table-cell` elements.

**The fix:** Use Flexbox.

```css
/* ❌ Idiotic — does nothing on block elements */
.div { vertical-align: middle; }

/* ✅ Correct */
.div { display: flex; align-items: center; }
```

---

### LF-30: Icon + text baseline misalignment

**The idiotic mistake:** An icon next to text is vertically misaligned. The default `vertical-align: baseline` puts the icon's baseline at the text's baseline, but icons often sit too low or too high.

**The fix:** Use Flexbox with `align-items: center`, OR set `vertical-align: middle` on the icon (if inline).

```css
/* ❌ Idiotic */
.button { /* nothing */ }
.button svg { /* nothing */ }
/* Icon sits too low */

/* ✅ Correct */
.button { display: inline-flex; align-items: center; gap: 8px; }
.button svg { width: 16px; height: 16px; }
```

---

### LF-31: Buttons not aligned with inputs

**The idiotic mistake:** A button next to an input is vertically misaligned because they have different heights or the button's text isn't centered.

**The fix:** Use Flexbox with `align-items: stretch` (or `center`) and ensure both have the same height.

```css
/* ❌ Idiotic — misaligned */
.input-group { /* nothing */ }
.input-group input { height: 36px; }
.input-group button { height: 32px; }  /* shorter! */

/* ✅ Correct */
.input-group { display: flex; gap: 8px; align-items: stretch; }
.input-group input { height: 40px; flex: 1; }
.input-group button { height: 40px; padding: 0 16px; }
```

---

## 8. Responsive Disasters

### LF-32: Desktop-first media queries

**The idiotic mistake:** `@media (max-width: 768px) { ... }` — writing desktop styles first, then overriding for mobile. This produces more CSS, is harder to maintain, and tends to leave desktop artifacts on mobile.

**The fix:** Mobile-first: base styles are mobile, `@media (min-width: 768px)` adds complexity for larger screens.

```css
/* ❌ Idiotic — desktop first */
.element { display: grid; grid-template-columns: 3fr 1fr; }
@media (max-width: 768px) {
  .element { grid-template-columns: 1fr; }  /* override */
}

/* ✅ Correct — mobile first */
.element { display: grid; grid-template-columns: 1fr; }
@media (min-width: 768px) {
  .element { grid-template-columns: 3fr 1fr; }  /* enhance */
}
```

---

### LF-33: Horizontal scroll on mobile

**The idiotic mistake:** The page has horizontal scroll on mobile. Usually caused by a fixed-width element, an element extending beyond viewport, or `100vw` (which includes scrollbar width).

**The fix:** Find the culprit with `* { outline: 1px solid red; }` in devtools. Common fixes:
- Replace `width: 100vw` with `width: 100%`
- Add `max-width: 100%` to wide elements
- Add `overflow-x: hidden` on the specific container (NOT body)

```css
/* ❌ Idiotic */
.hero { width: 100vw; }  /* includes scrollbar → horizontal scroll */

/* ✅ Correct */
.hero { width: 100%; }
```

---

### LF-34: Touch targets too small

**The idiotic mistake:** Icon buttons at 24×24px. Users can't tap accurately. WCAG 2.5.8 (AA, new in 2.2) requires 24×24px minimum, 44×44px recommended.

**The fix:** Minimum 44×44px touch target. The visible icon can be 20px; the clickable area uses padding.

```css
/* ❌ Idiotic — too small */
.icon-button { width: 24px; height: 24px; }

/* ✅ Correct */
.icon-button { width: 44px; height: 44px; display: flex; align-items: center; justify-content: center; }
.icon-button svg { width: 20px; height: 20px; }
```

---

### LF-35: Hover-only interactions on touch devices

**The idiotic mistake:** Critical UI only appears on `:hover`. On touch devices, there's no hover — the user can't access it.

**The fix:** Provide tap alternatives. Use `:hover` and `:focus` and `:active` together. For complex hover-revealed UI, provide a tap toggle.

```css
/* ❌ Idiotic — touch users can't access */
.dropdown { display: none; }
.menu:hover .dropdown { display: block; }

/* ✅ Correct — tap + hover */
.dropdown { display: none; }
.menu:hover .dropdown,
.menu:focus-within .dropdown,
.menu.open .dropdown { display: block; }
```

---

## 9. Form & Input Failures

### LF-36: Inputs without `box-sizing: border-box`

**The idiotic mistake:** See LF-08. Inputs with `width: 100%; padding: 12px;` overflow their container.

**The fix:** Global `box-sizing: border-box` reset.

---

### LF-37: Labels not associated with inputs

**The idiotic mistake:** A `<div>` that looks like a label, not a real `<label>`. Screen readers don't announce the association. Clicking the "label" doesn't focus the input.

**The fix:** Use `<label for="inputId">` paired with `<input id="inputId">`.

```html
<!-- ❌ Idiotic -->
<div class="label">Email</div>
<input type="email" />

<!-- ✅ Correct -->
<label for="email">Email</label>
<input id="email" type="email" />
```

---

### LF-38: Submit button outside `<form>`

**The idiotic mistake:** A submit button outside the `<form>` element. Pressing Enter in an input doesn't submit.

**The fix:** Put the button inside the `<form>`, or use `form="formId"` attribute.

```html
<!-- ❌ Idiotic — Enter doesn't submit -->
<form id="login">...</form>
<button>Submit</button>  <!-- outside form -->

<!-- ✅ Correct -->
<form id="login">
  ...
  <button type="submit">Submit</button>
</form>

<!-- ✅ Also correct (button outside, linked) -->
<form id="login">...</form>
<button type="submit" form="login">Submit</button>
```

---

### LF-39: No `autocomplete` attributes

**The idiotic mistake:** Inputs without `autocomplete`. Password managers can't fill them. Users have to type emails and passwords manually every time.

**The fix:** Add appropriate `autocomplete` values.

```html
<input type="email" autocomplete="email" />
<input type="password" autocomplete="current-password" />  <!-- login -->
<input type="password" autocomplete="new-password" />  <!-- signup -->
<input type="tel" autocomplete="tel" />
<input type="text" autocomplete="name" />
```

---

## 10. Modal/Dialog Failures

### LF-40: No focus trap

**The idiotic mistake:** When a modal opens, the user can Tab to elements behind it. Keyboard navigation escapes the modal.

**The fix:** Trap focus inside the modal. Use Radix UI's `<Dialog>`, or implement manually with a focus-trap function.

```jsx
// ✅ Use Radix UI (handles focus trap, restoration, escape, scroll lock)
import * as Dialog from '@radix-ui/react-dialog';

<Dialog.Root open={open} onOpenChange={setOpen}>
  <Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 bg-black/50" />
    <Dialog.Content className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
      <Dialog.Title>Modal Title</Dialog.Title>
      {/* content */}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
```

---

### LF-41: No escape key handler

**The idiotic mistake:** Modal doesn't close on Escape. Users are trapped.

**The fix:** Add `onKeyDown` handler for Escape, or use `<dialog>` element (native, handles Escape).

---

### LF-42: Background still scrollable

**The idiotic mistake:** When a modal opens, the background page still scrolls. Disorienting.

**The fix:** Lock body scroll when modal is open.

```css
/* When modal is open */
body.modal-open { overflow: hidden; }
```

```jsx
useEffect(() => {
  if (open) {
    document.body.classList.add('modal-open');
    return () => document.body.classList.remove('modal-open');
  }
}, [open]);
```

---

### LF-43: No close button or it's hidden

**The idiotic mistake:** Modal with no visible close button, or a close button that's only visible on hover.

**The fix:** Always show a close button (X icon) in the top-right. Make it keyboard-accessible.

---

### LF-44: Modal not centered properly

**The idiotic mistake:** Modal centered with `top: 50%; left: 50%; margin-top: -200px; margin-left: -300px;` — hardcoded offsets that break on resize.

**The fix:** Use Flexbox or `transform: translate(-50%, -50%)` with `position: fixed`.

```css
/* ❌ Idiotic — hardcoded offsets */
.modal { position: fixed; top: 50%; left: 50%; width: 600px; height: 400px; margin-top: -200px; margin-left: -300px; }

/* ✅ Correct */
.modal-overlay { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
.modal { max-width: 90vw; max-height: 90vh; overflow-y: auto; }
```

---

## 11. Image & Media Failures

### LF-45: No `width`/`height` attributes (layout shift)

**The idiotic mistake:** `<img src="photo.jpg">` with no dimensions. When the image loads, the page jumps (CLS).

**The fix:** Always include `width` and `height` attributes (the browser uses them to reserve space), OR use `aspect-ratio` in CSS.

```html
<!-- ❌ Idiotic — layout shift -->
<img src="photo.jpg" alt="..." />

<!-- ✅ Correct -->
<img src="photo.jpg" alt="..." width="800" height="600" />
<!-- Or with CSS -->
<img src="photo.jpg" alt="..." style="aspect-ratio: 4/3; width: 100%; object-fit: cover;" />
```

---

### LF-46: No `loading="lazy"` on below-fold images

**The idiotic mistake:** All images load immediately, slowing initial page load.

**The fix:** Add `loading="lazy"` to below-fold images. Above-fold images (hero, LCP) should NOT be lazy.

```html
<!-- ✅ Above-fold (LCP) — eager load -->
<img src="hero.jpg" alt="..." width="1920" height="1080" loading="eager" fetchpriority="high" />

<!-- ✅ Below-fold — lazy load -->
<img src="photo.jpg" alt="..." width="800" height="600" loading="lazy" />
```

---

### LF-47: No `srcset` for responsive images

**The idiotic mistake:** Serving a 4000px image to a 320px mobile screen. Wasted bandwidth, slow load.

**The fix:** Use `srcset` to serve appropriately-sized images.

```html
<img
  src="medium.jpg"
  srcset="small.jpg 480w, medium.jpg 768w, large.jpg 1024w"
  sizes="(max-width: 600px) 480px, (max-width: 900px) 768px, 1024px"
  alt="..."
/>
```

---

### LF-48: Background images without `object-fit`

**The idiotic mistake:** `<img>` with fixed width/height that doesn't match the image's aspect ratio → squished or stretched.

**The fix:** Use `object-fit: cover` (crop to fill) or `object-fit: contain` (fit within).

```css
/* ❌ Idiotic — squished */
.img { width: 300px; height: 200px; }
<img class="img" src="square.jpg" />  /* 1:1 image squished to 3:2 */

/* ✅ Correct */
.img { width: 300px; height: 200px; object-fit: cover; object-position: center; }
```

---

## 12. Specificity & Cascade Confusion

### LF-49: `!important` escalation

**The idiotic mistake:** Styles not applying, so the developer adds `!important`. Then more `!important`. Eventually everything is `!important` and nothing overrides anything.

**The fix:** Understand specificity. Use `@layer` (Baseline 2022+) for explicit cascade order. Avoid `!important` entirely.

```css
/* ❌ Idiotic */
.button { background: blue !important; }
.card .button { background: red !important; }
/* Confusing, unmaintainable */

/* ✅ Correct — cascade layers */
@layer base, components, utilities;

@layer components {
  .button { background: blue; }
  .card .button { background: red; }  /* higher specificity, no !important */
}
```

---

### LF-50: Inline styles overriding everything

**The idiotic mistake:** Using `style="..."` attributes to override CSS. They have highest specificity (except `!important`), making the CSS unmaintainable.

**The fix:** Use classes, not inline styles. Exception: dynamic values that change per-instance (and even then, prefer CSS custom properties).

```html
<!-- ❌ Idiotic -->
<div style="background: blue; padding: 20px; margin: 10px;">...</div>

<!-- ✅ Correct -->
<div class="card">...</div>
```

```css
.card { background: var(--surface); padding: var(--space-5); margin: var(--space-3); }
```

---

## The Layout Critic Checklist

Before shipping ANY UI, the critic verifies:

### Positioning
- [ ] No `position: absolute` for primary layout (only decorative overlays)
- [ ] No `float` for layout (only for text-wrapping images)
- [ ] No `display: table` for layout (use Flexbox/Grid)
- [ ] `position: sticky` elements actually stick (no `overflow: hidden` ancestor)
- [ ] `position: fixed` elements don't cover content (body has offset, or use sticky)

### Sizing
- [ ] No fixed `width: Npx` on containers (use `max-width`)
- [ ] Text containers have `max-width: 65ch` for readability
- [ ] Global `box-sizing: border-box` reset present
- [ ] Flex children have `min-width: 0` (or `min-height: 0` for column)
- [ ] No fixed `height` on variable-content containers (use `min-height`)
- [ ] Images have `max-width: 100%; height: auto`
- [ ] Media containers have `aspect-ratio`

### Overflow
- [ ] No `overflow: hidden` on body (kills sticky)
- [ ] Long-text containers have `overflow-wrap: break-word`
- [ ] Modals have `max-height: 90vh` and scrollable body
- [ ] No unnecessary nested scroll containers

### Stacking
- [ ] z-index values come from a token ladder (z-10, z-20, ..., z-50)
- [ ] No `z-index: 9999` (use tokens)
- [ ] If z-index isn't working, checked ancestors for transform/filter/opacity creating stacking contexts

### Spacing
- [ ] All spacing values are on the 8pt grid (4, 8, 12, 16, 24, 32, 48, 64, 88)
- [ ] Flex/Grid containers use `gap`, not child margins
- [ ] No `margin: 0 auto` on flex children (use `justify-content: center`)

### Flexbox/Grid
- [ ] 2D layouts use Grid, not nested Flexbox
- [ ] `flex: 1` children have `min-width: 0`
- [ ] `justify-content` (main axis) and `align-items` (cross axis) used correctly

### Alignment
- [ ] Vertical centering uses Flexbox, not `line-height` or `vertical-align`
- [ ] Icon + text combos use Flexbox with `align-items: center`
- [ ] Buttons + inputs in a group use Flexbox with `align-items: stretch` and matching heights

### Responsive
- [ ] Mobile-first media queries (`min-width`, not `max-width`)
- [ ] No horizontal scroll on mobile (no `100vw`, no fixed widths)
- [ ] Touch targets ≥ 44×44px
- [ ] No hover-only interactions (provide tap alternative)

### Forms
- [ ] All inputs have associated `<label for>`
- [ ] Submit buttons are inside `<form>` (or use `form="id"`)
- [ ] All inputs have `autocomplete` attributes

### Modals
- [ ] Focus is trapped inside modal when open
- [ ] Escape key closes modal
- [ ] Body scroll is locked when modal open
- [ ] Close button is always visible
- [ ] Modal is centered with Flexbox, not hardcoded offsets

### Images
- [ ] All images have `width`/`height` attributes or `aspect-ratio`
- [ ] Below-fold images have `loading="lazy"`
- [ ] Responsive images use `srcset`
- [ ] Images use `object-fit: cover` (not squished)

### Cascade
- [ ] No `!important` (use cascade layers)
- [ ] No inline styles (use classes + CSS custom properties)

---

*End of layout-failures catalog. 50 failures + a 40-item checklist. Every one has a deterministic fix. The critic refuses to ship if any appear.*
