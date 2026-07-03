# Accessibility — WCAG 2.2 and Beyond

> 95.9% of homepages fail WCAG (WebAIM Million 2026). The training data is broken. Without explicit enforcement, you will reproduce the broken norm. Accessibility is not optional; it is the baseline.

## WCAG 2.2 quick reference (most-cited Success Criteria)

### Perceivable

| SC | Requirement | How to verify |
|---|---|---|
| 1.1.1 Non-text Content (A) | All images have `alt` text. Decorative images use `alt=""`. | `check-a11y.py` |
| 1.3.1 Info and Relationships (A) | Use semantic HTML (`<button>`, `<nav>`, `<main>`, `<h1>-<h6>`), not divs with ARIA. | `validate-output.py` |
| 1.4.3 Contrast (Minimum) (AA) | Body text 4.5:1, large text 3:1. | `check-contrast.py` |
| 1.4.4 Resize Text (AA) | Page works at 200% zoom. | Manual |
| 1.4.10 Reflow (AA) | Page works at 320px width (no horizontal scroll). | `validate-output.py` |
| 1.4.11 Non-text Contrast (AA) | UI components (borders, icons) 3:1. | `check-contrast.py` |
| 1.4.12 Text Spacing (AA) | Page works with custom text spacing. | Manual |

### Operable

| SC | Requirement | How to verify |
|---|---|---|
| 2.1.1 Keyboard (A) | All functionality available via keyboard. | `check-a11y.py` |
| 2.1.2 No Keyboard Trap (A) | Focus can move away from any component. | Manual |
| 2.4.3 Focus Order (A) | Focus follows logical order. | Manual |
| 2.4.7 Focus Visible (AA) | Focus indicator is visible. Never `outline: none` without replacement (AP-12). | `validate-output.py` |
| 2.4.11 Focus Not Obscured (AA, new in 2.2) | Focused element is not hidden by sticky headers/footers. | Manual |
| 2.3.3 Animation from Interactions (AAA) | `prefers-reduced-motion` respected (AP-14). | `validate-output.py` |
| 2.5.5 Target Size (AAA) / 2.5.8 (AA, new in 2.2) | Touch targets ≥ 24px (AA) or 44px (AAA). | `validate-output.py` |

### Understandable

| SC | Requirement | How to verify |
|---|---|---|
| 3.2.1 On Focus (A) | No unexpected context change on focus. | Manual |
| 3.2.2 On Input (A) | No unexpected context change on input. | Manual |
| 3.3.1 Error Identification (A) | Errors are clearly identified. | `validate-output.py` |
| 3.3.2 Labels or Instructions (A) | Forms have labels and instructions. | `check-a11y.py` |
| 3.3.3 Error Suggestion (AA) | Errors include suggestions for correction. | Manual |

### Robust

| SC | Requirement | How to verify |
|---|---|---|
| 4.1.2 Name, Role, Value (A) | All UI components have accessible names and roles. | `check-a11y.py` |
| 4.1.3 Status Messages (AA) | Status messages announced without stealing focus. | `check-a11y.py` |

## Semantic HTML first

Use the right element. Don't use `<div>` when a semantic element exists.

```html
<!-- ❌ Bad -->
<div class="button" onclick="submit()">Save</div>
<div class="nav">...</div>
<div class="heading">Features</div>

<!-- ✅ Good -->
<button onclick="submit()">Save</button>
<nav>...</nav>
<h2>Features</h2>
```

**Semantic elements to use:**
- `<header>`, `<nav>`, `<main>`, `<aside>`, `<footer>` — page landmarks
- `<section>`, `<article>` — content grouping
- `<h1>` to `<h6>` — headings (only one `<h1>` per page)
- `<button>` — clickable actions (NOT `<div onclick>`)
- `<a>` — navigation (NOT `<button onclick="location.href=...">`)
- `<form>` — form wrapper (Enter submits)
- `<label>` — form labels (paired with `<input id>`)
- `<fieldset>` + `<legend>` — grouped form fields (radio groups)
- `<dialog>` — modal (native, with focus trap)
- `<details>` + `<summary>` — disclosure (no JS needed)
- `<table>`, `<thead>`, `<tbody>`, `<th>`, `<td>` — tabular data

## ARIA: only when semantic HTML can't do the job

**The ARIA paradox (WebAIM Million 2026):** Pages with more ARIA attributes have MORE errors, not fewer. The model adds ARIA without understanding it. Default to semantic HTML.

**Rules:**
1. If a semantic HTML element exists, use it. Don't add ARIA.
2. ARIA doesn't add behavior — it only exposes semantics to assistive tech. You still need JS.
3. Never use `role="button"` on a `<div>` — use a `<button>`.
4. `aria-label` only when the accessible name is not visible. If the button text says "Save", don't add `aria-label="Save"`.
5. `aria-hidden="true"` only for decorative elements. Never hide focusable elements.

**When ARIA is appropriate:**
- `aria-expanded` on accordions/menus
- `aria-selected` on tabs
- `aria-busy` on loading content
- `aria-live="polite"` for status messages
- `aria-describedby` for tooltips/help text
- `role="alert"` for errors

## Focus management

### `:focus-visible` (not `:focus`)

```css
/* ❌ Bad — outline removed, no replacement (AP-12) */
*:focus { outline: none; }

/* ✅ Good — :focus-visible shows ring only for keyboard users */
*:focus { outline: none; }
*:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
```

`:focus` shows for both mouse and keyboard. `:focus-visible` shows only for keyboard. This prevents the focus ring from appearing on mouse click (which looks ugly) while keeping it for keyboard navigation.

### Focus trap (for modals)

When a modal opens, focus should be trapped inside until closed. Use Radix UI's `<Dialog>` or implement manually:

```js
function trapFocus(element) {
  const focusable = element.querySelectorAll('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"])');
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  
  element.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
  
  first.focus();
}
```

**Better:** Just use Radix UI primitives. They handle focus trap, restore focus on close, and keyboard nav.

### Focus restoration

When a modal closes, focus should return to the element that opened it. Radix handles this automatically.

## Touch targets

| Standard | Minimum | Recommended |
|---|---|---|
| Apple HIG | 44×44px | 44×44px |
| Material Design | 48×48px | 48×48px |
| WCAG 2.5.5 (AAA) | 44×44px | 44×44px |
| WCAG 2.5.8 (AA, new in 2.2) | 24×24px | 24×24px (minimum), 44×44px (recommended) |

**Implementation:** The visible icon/text may be smaller, but the clickable area must meet the minimum. Use padding to expand the clickable area:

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

## Forms

### Label association

```html
<!-- ✅ Good — <label> paired with <input id> -->
<label for="email">Email</label>
<input id="email" type="email" name="email" />

<!-- ✅ Also good — <label> wrapping <input> -->
<label>
  Email
  <input type="email" name="email" />
</label>

<!-- ❌ Bad — div that looks like a label -->
<div class="label">Email</div>
<input type="email" name="email" />
```

### Required fields

```html
<label for="email">
  Email
  <span aria-hidden="true" class="text-red-500">*</span>
</label>
<input id="email" type="email" required aria-required="true" />
```

### Error messages

```html
<label for="email">Email</label>
<input
  id="email"
  type="email"
  aria-invalid="true"
  aria-describedby="email-error"
/>
<p id="email-error" role="alert" class="text-red-500 text-sm">
  Please enter a valid email address.
</p>
```

### Autocomplete

Use correct `autocomplete` values for password managers:

```html
<input type="email" autocomplete="email" />
<input type="password" autocomplete="current-password" />
<input type="password" autocomplete="new-password" />
<input type="tel" autocomplete="tel" />
<input type="text" autocomplete="name" />
<input type="text" autocomplete="given-name" />
<input type="text" autocomplete="family-name" />
<input type="text" autocomplete="street-address" />
<input type="text" autocomplete="postal-code" />
```

## Images

### Alt text rules

| Image type | `alt` value |
|---|---|
| Informative (conveys meaning) | Descriptive text ("Brian Teeman speaking at Joomla conference") |
| Decorative (purely visual) | `alt=""` (empty) |
| Functional (icon button) | Describe the action ("Search", "Close") |
| Complex (chart, diagram) | Brief `alt` + longer description in `aria-describedby` or adjacent text |

**Never:**
- ❌ `alt="image"` (useless)
- ❌ `alt="logo"` (describe what the logo says)
- ❌ Missing `alt` attribute entirely
- ❌ AI-generated alt text that says "A man at a podium" instead of "Brian Teeman speaking about accessibility"

## Screen reader testing checklist

- [ ] All images have appropriate `alt` text
- [ ] All buttons have accessible names (text or `aria-label`)
- [ ] All links have descriptive text (not "click here")
- [ ] Form fields have associated `<label>` elements
- [ ] Error messages are announced (`role="alert"` or `aria-live`)
- [ ] Heading hierarchy is correct (h1 → h2 → h3, no skips)
- [ ] Landmarks are present (`<main>`, `<nav>`, `<header>`, `<footer>`)
- [ ] Focus order is logical
- [ ] Focus is visible (`:focus-visible`)
- [ ] No keyboard traps
- [ ] Dynamic content changes are announced (`aria-live`)
- [ ] `prefers-reduced-motion` is respected
