# Anti-Patterns — The AI Tells Ban List

> This is the highest-leverage file in the skill. Anti-pattern catalogs are uniquely valuable because they target the model's defaults directly: they are negative knowledge ("don't do X"), so they don't compete with the model's judgment — they remove specific failure modes from the distribution.

Each anti-pattern has: the pattern, why it's bad, what to do instead, and a deterministic detector flag (if mechanical).

---

## AP-01: Indigo / violet / purple as primary color without brand justification

**Pattern:** `bg-indigo-600`, `text-purple-500`, `from-indigo-500 to-purple-600` — the raw Tailwind defaults appear in production code with no theme override.

**Why it's bad:** Adam Wathan's 2020 indigo-500 choice in Tailwind UI propagated through the training-data feedback loop. Every AI-generated UI on earth is now indigo. This is the single most-documented AI UI failure mode. The Reddit thread "AI has a Purple Problem" (r/webdev) collected dozens of examples. Users can identify AI-generated UI within seconds because of this.

**What to do instead:** Require a `tailwind.config.js` theme extension mapping `primary`, `secondary`, `accent`, `muted`, `border`, `background` to brand-specific OKLCH values. Forbid raw `bg-indigo-*`, `text-purple-*`, `bg-violet-*`, `from-indigo-*`, `to-purple-*` in component code. Only `bg-primary`, `text-accent`, etc.

**Detector:** `validate-output.py` greps for `indigo-`, `purple-`, `violet-`, `from-indigo`, `to-purple`. Fails if found in component code.

---

## AP-02: Inter typeface without explicit justification

**Pattern:** `font-family: 'Inter', sans-serif` as the default body font, with no reasoning.

**Why it's bad:** Inter is the AI default. It is a fine font, but it is overused to the point of being invisible. Using Inter signals "I didn't think about typography." Premium UI uses Geist (Vercel), SF Pro (Apple), or a deliberate choice like Playfair Display (editorial), JetBrains Mono (technical), or a brand-specific custom font.

**What to do instead:**
- SaaS / dev tools → Geist (Vercel's font, designed for UI)
- Editorial / content → Playfair Display (headlines) + Inter or Geist (body)
- Apple platforms → SF Pro
- Material Design → Roboto Flex
- CJK → Noto Sans (variable)
- If the user has a brand font → use it (run `extract-tokens.py`)

**Detector:** `validate-output.py` flags `font-family: 'Inter'` without a comment explaining the choice.

---

## AP-03: Three equal-height cards in a row

**Pattern:** `<div class="grid grid-cols-3 gap-6">` with three `<Card>` children, each same height, each with an icon + title + description.

**Why it's bad:** This is THE canonical AI tell. Every AI-generated SaaS landing page has it. It is the visual equivalent of "I am an AI and I have no taste." It is also bad design: three equal cards have no hierarchy, no rhythm, no information density variation.

**What to do instead:**
- If you need 3 features: make one a hero feature (2x width or 2x height) and the other two secondary. Bento grid.
- If you need 3 equal items: question whether they really are equal. If yes, use a horizontal list or a table, not cards.
- If you need a feature grid: vary card sizes (bento), use 2 or 4 columns (not 3), or use a vertical stack with alternating image/text.

**Detector:** `validate-output.py` checks for `grid-cols-3` with 3+ card-like children of equal height.

---

## AP-04: Em-dash (—) as separator in headings or marketing copy

**Pattern:** "Beautiful — Powerful — Fast" or "The platform — for everything"

**Why it's bad:** Em-dashes as separators are an AI tell. The model over-uses them because they appear in the training corpus as "designed" copy. They are actually a signal that an AI wrote it. Also: screen readers announce em-dashes as "dash" which is disruptive.

**What to do instead:**
- Use a regular hyphen with spaces: "Beautiful - Powerful - Fast" (still not great, but less AI)
- Better: use a bullet or pipe: "Beautiful · Powerful · Fast"
- Best: restructure the copy so no separator is needed: "Beautiful, powerful, and fast."
- In headings: use a line break or a smaller subtitle instead of an em-dash separator.

**Detector:** `validate-output.py` counts em-dashes (U+2014) in heading text and marketing copy. Fails if > 0 in headings, > 2 per page in copy.

---

## AP-05: Section-number eyebrows ("01 — Features")

**Pattern:** `<p class="text-sm text-muted">01 — Features</p>` above every section heading.

**Why it's bad:** Section-number eyebrows are an AI tell. They signal "I am an AI and I am organizing information." Real designers use them rarely and intentionally. The model uses them reflexively on every section.

**What to do instead:**
- Remove the eyebrow entirely. Let the heading stand alone.
- If you need a kicker (small text above heading), use a category label without a number: "Features" or "Pricing" (not "01 — Features").
- If you need numbering (for a process or steps), use a numbered list inside the section, not an eyebrow above it.

**Detector:** `validate-output.py` greps for `^\d{1,2}\s*[—–-]` in heading-adjacent text. Fails if found.

---

## AP-06: Version labels in heroes ("v3.0", "Now live")

**Pattern:** `<span class="badge">v3.0</span>` or `<span class="badge">✨ Now live</span>` in the hero section.

**Why it's bad:** Version labels in heroes are an AI tell. Real products put version info in changelogs, not heroes. The hero is for the value proposition, not the version number.

**What to do instead:**
- Remove the version label from the hero.
- If the user wants to announce a new version: use a top banner ("New: v3.0 is here. Read the changelog →") separate from the hero.
- If the user wants to show the product is "live": use a subtle status indicator in the nav, not the hero.

**Detector:** `validate-output.py` greps for `v\d+\.\d+` or "Now live" or "New:" in hero text. Fails if found.

---

## AP-07: Gradient text headlines

**Pattern:** `<h1 class="bg-clip-text text-transparent bg-gradient-to-r from-indigo-500 to-purple-600">`

**Why it's bad:** Illegible at small sizes, fails WCAG AA in most cases, AI tell (every AI-generated SaaS landing page has one), cannot be overridden by user style sheets, breaks in high-contrast mode.

**What to do instead:** Use solid text colors. If a gradient effect is essential, apply it to a decorative element behind the text (e.g., a gradient underline or a gradient background shape), not the text itself.

**Detector:** `validate-output.py` greps for `bg-clip-text` + `text-transparent`. Fails if found on a heading element.

---

## AP-08: Glassmorphism on content surfaces

**Pattern:** `backdrop-blur-md bg-white/30` on cards, modals, navigation, or any content-bearing surface.

**Why it's bad:** Low contrast (text on busy background fails WCAG AA), `backdrop-filter` drops in PDF/print and on low-end devices, performance cost (GPU compositing), dated 2020-2022 aesthetic.

**What to do instead:** Use solid backgrounds with proper contrast. If a frosted effect is essential (and the user explicitly requests it), verify contrast with the actual background image (not a placeholder), and ship a solid fallback: `@supports not (backdrop-filter: blur(10px)) { .glass { background: var(--surface); } }`

**Detector:** `validate-output.py` greps for `backdrop-blur` on elements containing text. Flags for review.

---

## AP-09: Neumorphism

**Pattern:** Soft inflated shadows on same-color backgrounds: `box-shadow: 5px 5px 10px #ccc, -5px -5px 10px #fff;` on a `#f0f0f0` button.

**Why it's bad:** Essentially incompatible with WCAG AA contrast. The shadows are the only visual distinction, and they fail at AA. Dated 2020 aesthetic. Accessibility nightmare for low-vision users.

**What to do instead:** Use solid borders + standard shadows. If a soft look is desired, use a subtle 1px border + Rauno's `--shadow-small: 0 5px 10px rgba(0,0,0,.12)`.

**Detector:** `validate-output.py` greps for dual `box-shadow` with opposite offsets (heuristic). Flags for review.

---

## AP-10: `position: absolute` for non-decorative layout

**Pattern:** Using `position: absolute` to position content elements (headlines, buttons, cards) relative to the page or a container.

**Why it's bad:** Absolute positioning has no global layout model. Elements overlap, z-index chaos ensues, responsive behavior breaks. This is especially common with GLM-family models. The model emits `position: absolute` without a coherent stacking context plan.

**What to do instead:** Use Flexbox for 1D layouts, CSS Grid for 2D layouts. Reserve `position: absolute` for decorative overlays (tooltips, badges, background shapes) that should not affect document flow. If you need stacking, use `z-index` from a token ladder (z-10, z-20, z-30, z-40, z-50), never `z-index: 9999`.

**Detector:** `validate-output.py` greps for `position: absolute` and checks if the element contains text or interactive content. Fails if found on content elements.

---

## AP-11: `transition: all`

**Pattern:** `transition: all 150ms ease` on every element.

**Why it's bad:** Causes jank (animates properties you didn't intend), surprise animations (user hovers and a property you forgot about animates), performance cost (browser checks every animatable property on every change).

**What to do instead:** Always specify the exact property: `transition: transform 150ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1)`.

**Detector:** `validate-output.py` greps for `transition: all` or `transition-property: all`. Fails if found.

---

## AP-12: `outline: none` without `:focus-visible` replacement

**Pattern:** `*:focus { outline: none; }` or `outline: none` on buttons/links.

**Why it's bad:** Keyboard users cannot see which element is focused. WCAG 2.4.7 failure. Common in AI-generated UI because tutorials remove outlines for aesthetics without adding replacements.

**What to do instead:** Use `:focus-visible` (Baseline 2019+) to show a custom focus ring only for keyboard users, not mouse users. Style: `outline: 2px solid var(--accent); outline-offset: 2px;` on `:focus-visible`. Never `outline: none` without a visible replacement.

**Detector:** `validate-output.py` greps for `outline: none` or `outline-0` and checks for a corresponding `:focus-visible` rule. Fails if `outline: none` without replacement.

---

## AP-13: WCAG AA contrast failure

**Pattern:** `text-gray-400` on `bg-white` (contrast ratio ~2.5:1), or any text/background pair below 4.5:1.

**Why it's bad:** WebAIM Million 2026: low-contrast text is the #1 most common WCAG failure, present on 84.6% of home pages. Excludes users with low vision, aging eyes, or bright sunlight. Also looks timid, not premium.

**What to do instead:** Run `check-contrast.py` on every generated CSS. Use OKLCH color tokens pre-verified for contrast. Body text 4.5:1 (AA), large text 3:1, hero copy 7:1 (AAA), placeholder text 4.5:1 (often forgotten).

**Detector:** `check-contrast.py` parses CSS, computes contrast ratio for every text/background pair. Fails if any pair < 4.5:1.

---

## AP-14: Missing `prefers-reduced-motion`

**Pattern:** Animations play for everyone, including users with vestibular disorders who have requested reduced motion at the OS level.

**Why it's bad:** WCAG 2.3.3 failure. Users with vestibular disorders can experience nausea, dizziness, or seizures from unexpected motion. Tutorials rarely include the media query because it's not visually interesting.

**What to do instead:** Every animation must ship with:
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

**Detector:** `validate-output.py` greps for `prefers-reduced-motion`. Fails if animations exist without the media query.

---

## AP-15: Light-only design

**Pattern:** Generated UI is light-only, no `prefers-color-scheme: dark` block.

**Why it's bad:** Violates settled consensus across all top skills (Impeccable, Taste Skill, UI UX Pro Max all mandate dual-mode). Modern premium UI is dark-mode-aware by default. Users on OLED screens prefer dark mode. Shipping light-only signals "I didn't think about dark mode."

**What to do instead:** Always ship both modes. Use CSS custom properties for all colors:
```css
:root { --bg: oklch(0.98 0 0); --text: oklch(0.15 0 0); }
@media (prefers-color-scheme: dark) {
  :root { --bg: oklch(0.15 0 0); --text: oklch(0.95 0 0); }
}
```
Use off-black (`#0a0a0a` / `oklch(0.15 0 0)`) not pure black (`#000`). Use the inset-shadow border technique in dark mode (see `references/color.md#dark-mode`).

**Detector:** `validate-output.py` greps for `prefers-color-scheme`. Fails if not found in global CSS.

---

## AP-16: Missing component states (happy-path bias)

**Pattern:** A list component renders perfectly with 10 items; renders nothing with 0 items; shows nothing during fetch; shows nothing on fetch error.

**Why it's bad:** AI optimizes for the happy path (Section 5.8 of research report). Real users encounter empty, loading, and error states constantly. A component that doesn't handle them is broken.

**What to do instead:** Every data-bound component must ship 8 states:
1. **Default** — resting state
2. **Hover** — subtle bg change + cursor pointer + lift (`translateY(-2px)`)
3. **Focus** — `:focus-visible` ring (2px offset, accent color)
4. **Active** — pressed state, `scale(0.98)`, darker bg
5. **Disabled** — reduced opacity (50%), `cursor: not-allowed`, `aria-disabled`
6. **Empty** — copy + illustration + CTA ("No items yet. Create one?")
7. **Loading** — skeleton (not spinner) for >500ms operations
8. **Error** — copy + retry button + error code

See `references/states.md` for implementation patterns.

**Detector:** `validate-output.py` checks for the 8 states on data-bound components.

---

## AP-17: "No data" empty state

**Pattern:** `<div>No data</div>` or `<div>No items found</div>`.

**Why it's bad:** Unhelpful, breaks the user's flow, signals broken UI. The user doesn't know why it's empty or what to do next.

**What to do instead:** Every empty state must have:
1. A clear headline ("No items yet")
2. A supportive sentence ("Items you create will appear here")
3. A CTA ("Create item" button)
4. Optional illustration

The empty state is a feature, not a failure. It's an opportunity to guide the user to the next action.

**Detector:** `validate-output.py` greps for "No data", "No items", "Nothing here", "Empty" as the entire text content of an element. Fails if found without surrounding copy + CTA.

---

## AP-18: Pure `#000` / `#fff` backgrounds

**Pattern:** `background: #000` or `bg-black` in dark mode. `background: #fff` or `bg-white` in light mode.

**Why it's bad (for #000):** Pure black creates a halation effect on OLED screens (white text glows into the black). Looks harsh, not premium. Apple, Linear, Vercel all use off-black.

**Why it's bad (for #fff):** Pure white is too bright for extended reading. Premium light mode uses off-white (`#fafafa`, `#f8f8f8`, `oklch(0.98 0 0)`).

**What to do instead:**
- Light mode bg: `oklch(0.98 0 0)` or `#fafafa`
- Dark mode bg: `oklch(0.15 0 0)` or `#0a0a0a`
- Reserve pure black for OLED-specific design (video players). Reserve pure white for print.

**Detector:** `validate-output.py` greps for `#000` / `#fff` / `rgb(0,0,0)` / `rgb(255,255,255)` / `bg-black` / `bg-white` as backgrounds. Flags for review.

---

## AP-19: Mixed border radii

**Pattern:** `rounded-[7px]`, `rounded-[13px]`, `rounded-[22px]` — arbitrary radius values in the same component.

**Why it's bad:** Visual inconsistency, no rhythm, signals carelessness.

**What to do instead:** Use the 4-token scale:
- `4px` (inputs, small buttons, tags)
- `8px` (cards, default buttons, modals-small)
- `16px` (large cards, modals-large, sections)
- `9999px` (pills, avatars, circular elements)

Apply the "outer = inner + padding" rule: if a card has `rounded-lg (8px)` and `p-4 (16px)`, the inner image should be `rounded-md (4px)`, not `rounded-lg`.

**Detector:** `validate-output.py` extracts all `border-radius` values and checks they're in the set {4, 8, 16, 9999}. Fails if arbitrary values found.

---

## AP-20: Animating width/height/top/left/margin/padding

**Pattern:** `transition: width 300ms ease` or `animation` that animates layout properties.

**Why it's bad:** Causes layout thrash (browser re-runs layout on every frame), jank (sub-60fps), high CPU usage. The cardinal sin of web animation.

**What to do instead:** Only animate `transform` and `opacity`.
- For width/height changes: use `transform: scaleX()` / `scaleY()` with `transform-origin`.
- For position: use `transform: translate()`.
- For margin/padding: animate `transform` on a child element instead.

**Detector:** `validate-output.py` greps for `transition:.*width`, `transition:.*height`, `transition:.*top`, `transition:.*left`, `transition:.*margin`, `transition:.*padding`. Fails if found.

---

## AP-21: `disabled` attribute with tooltip (bonus)

**Pattern:** `<button disabled title="Fill in the form first">Submit</button>`

**Why it's bad:** Disabled buttons are not focusable, so keyboard and screen reader users cannot reach them to trigger the tooltip. The tooltip is invisible to the people who need it most.

**What to do instead:** Use `aria-disabled="true"` instead of `disabled`. The button remains focusable. Show the help text adjacent to the button, not in a tooltip. Or better: do not disable the button at all; let the user click it and show a clear error message.

---

## AP-22: Generic step labels (bonus)

**Pattern:** "Step 1", "Step 2", "Step 3" or "First, Second, Third" as the only label in a process.

**Why it's bad:** Generic labels carry no information. The user has to read the content to know what each step is. This is an AI tell — the model defaults to generic labels because it doesn't know the domain.

**What to do instead:** Use descriptive labels: "Connect your database", "Choose your schema", "Deploy". The label should tell the user what happens in that step without reading the body.

---

## AP-23: `border-t` + `border-b` on every row (bonus)

**Pattern:** Every table row has both `border-t` and `border-b`, creating double-thick lines between rows.

**Why it's bad:** Visual clutter, AI tell. Real tables use either `border-t` only (lines above each row, none below the last) or no row borders + zebra striping.

**What to do instead:** Use `divide-y divide-border` (Tailwind) which puts a single border between rows, not on both sides of each row.

---

## AP-24: Decorative status dots (bonus)

**Pattern:** `<span class="h-2 w-2 rounded-full bg-green-500" />` next to "Active" or "Online" text, with no semantic meaning.

**Why it's bad:** Pure decoration that adds visual noise. If the status is already conveyed by text, the dot is redundant. If the dot conveys additional information (e.g., color = status type), it needs `aria-label` and the color must not be the only signal (WCAG 1.4.1).

**What to do instead:** Either remove the dot (let the text convey status) or make it meaningful (color + shape + label, with `aria-label` for screen readers).

---

## AP-25: Weather/locale strips in heroes (bonus)

**Pattern:** A thin strip at the top of the page showing "San Francisco · 18°C · ☀️" or similar.

**Why it's bad:** AI tell (the model thinks this looks "dynamic" and "personalized"), adds noise, rarely useful, wastes premium hero space.

**What to do instead:** Remove it. If location/weather is genuinely relevant (e.g., a weather app), put it in the content area, not a decorative strip.

---

*End of anti-patterns catalog. 25 anti-patterns total. Each is a refusal trigger for the critic. Update this file quarterly as new AI tells emerge.*
