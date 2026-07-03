# Brand Register — Landing Pages, Marketing, Campaigns

> The brand register is for surfaces where the goal is to persuade, impress, or tell a story. Landing pages, portfolios, campaign microsites, agency sites. This is where variance is higher, motion is richer, and the aesthetic is more expressive than the product register.

## When to use the brand register

| Surface | Use brand register? |
|---|---|
| Landing page (marketing) | ✅ Yes |
| Hero section | ✅ Yes |
| Pricing page | ✅ Yes (but with product register for the table) |
| Campaign microsite | ✅ Yes |
| Portfolio / agency site | ✅ Yes |
| About page | ✅ Yes |
| Blog (editorial) | ✅ Yes |
| Dashboard | ❌ No — use product register |
| Admin tool | ❌ No — use product register |
| Settings page | ❌ No — use product register |
| Forms | ❌ No — use product register |

## Brand register characteristics

- **Variance:** 4-8 (higher than product's 2-4). Mix card sizes, use bento grids, full-bleed elements.
- **Motion:** 5-7 (richer than product's 2-3). Scroll-triggered reveals, entrance animations, hover choreography.
- **Density:** 3-5 (lower than product's 6-9). More whitespace, larger type, fewer elements per screen.
- **Type scale:** Larger (hero 48-76px, body 18px). More dramatic contrast.
- **Color:** More expressive. Gradients acceptable for backgrounds (not text). Full-bleed color sections acceptable.
- **Imagery:** Full-bleed images, illustrations, screenshots. Not just icons.

## Brand register rules

### Do
- ✅ Use a named aesthetic register (Swiss Minimal, Editorial Serif, Brutalist, Bento-Modern, Soft-Organic — see `aesthetics.md`)
- ✅ Form a Design Read before generating
- ✅ Use full-bleed sections (image, color, or both) to create rhythm
- ✅ Vary section heights — don't make every section the same height
- ✅ Use one "hero" element per section (large image, big stat, pull quote)
- ✅ Use generous whitespace (40%+ empty space per section)
- ✅ Use scroll-triggered reveals (subtle, 300ms, fade + translateY)
- ✅ Use hover choreography on cards (lift + shadow + icon animation)
- ✅ Write real, specific copy (not "Powerful. Beautiful. Fast.")
- ✅ Include social proof (logos, testimonials, stats) — but tastefully

### Don't
- ❌ Three equal-height cards in a row (AP-03)
- ❌ Indigo/violet gradient hero (AP-01)
- ❌ Gradient text headlines (AP-07)
- ❌ Em-dash separators in copy (AP-04)
- ❌ Section-number eyebrows (AP-05)
- ❌ Version labels in heroes (AP-06)
- ❌ Glassmorphism on content (AP-08)
- ❌ Generic "No data" empty states (AP-17 — but this is rare on brand surfaces)
- ❌ More than 3 font families
- ❌ Stock photos of diverse people pointing at laptops
- ❌ Count-up animations for stats (just show the number)
- ❌ Auto-playing video
- ❌ Lorem ipsum (write real copy or use `[TODO: copy]` placeholder)

## Brand register section anatomy

A typical brand-register landing page has these sections, in order:

1. **Nav** — logo + 3-5 links + CTA button. Sticky on scroll.
2. **Hero** — headline + subheadline + CTA + visual (screenshot, illustration, or product demo). Full-bleed optional.
3. **Social proof** — "Trusted by" + 4-6 logos. Subtle, small.
4. **Features** — 3-6 features. NOT 3 equal cards. Use bento grid, alternating image/text, or vertical stack with large numbers.
5. **How it works** — 3-4 steps. Numbered, with visuals.
6. **Testimonial** — 1 large pull quote (not 3 small cards). Attribution + photo + company.
7. **Pricing** — 3 tiers (if applicable). Highlight the middle one. Use product register for the comparison table.
8. **FAQ** — 5-8 questions. Use `<details>`/`<summary>` for accessibility.
9. **CTA** — final call to action. Large headline + button. Different background color from rest of page.
10. **Footer** — logo + link columns + legal. Subtle.

**Not every page needs all 10.** Pick the sections that serve the story. A landing page might be just: Hero → Features → CTA. A pricing page might be: Hero → Pricing table → FAQ → CTA.

## Brand register copy rules

The critic rejects generic copy. Specifically:

- ❌ "Powerful, beautiful, and fast" (says nothing)
- ❌ "The platform for everything" (means nothing)
- ❌ "Quietly in use at [company]" (AI tell)
- ❌ "Built for the modern [X]" (cliché)
- ❌ "Reimagining [X] for the AI era" (buzzword soup)
- ❌ "Seamlessly integrate" (marketing fluff)
- ❌ "Leverage cutting-edge technology" (empty)

**Instead, write specific copy:**
- ✅ "Deploy in 3 minutes" (specific, verifiable)
- ✅ "Used by 12,000 developers" (concrete number)
- ✅ "The only deploy platform with built-in analytics" (specific differentiator)
- ✅ "Cuts deploy time from 15 minutes to 90 seconds" (measurable benefit)

If you can't write specific copy, use `[TODO: write specific copy here — what's the concrete benefit?]` as a placeholder. Don't ship generic copy.

## Brand register visual rules

### Hero visuals
- **Screenshot** — product screenshot in a browser frame (preferred for SaaS)
- **Illustration** — custom illustration (not stock). Abstract is OK.
- **Product demo** — animated GIF or short looping video (muted, with controls)
- **No visual** — text-only hero with bold typography (brutalist or editorial)

**Forbidden hero visuals:**
- ❌ Stock photo of diverse people looking at a laptop
- ❌ Abstract gradient blob
- ❌ 3D render of floating shapes
- ❌ AI-generated image (unless explicitly requested)

### Section visuals
- **Full-bleed image** — image spans full width, text overlays or sits below
- **Side-by-side** — text on one side, image on the other (alternate sides for rhythm)
- **Inset image** — image inside a card or frame, with whitespace around
- **No image** — text-only section with bold typography

### Icons
- **Lucide** for SaaS/dev tools (Swiss Minimal, Bento-Modern)
- **Phosphor** for consumer/editorial (Editorial Serif, Soft-Organic)
- **Custom** for brutalist (don't use icon libraries; draw simple shapes)
- **No emoji** as icons (AP — settled consensus)

## Brand register motion rules

- **Entrance animations:** fade + translateY(8px) → 0. 300ms. Stagger by 50ms (max 5 items).
- **Scroll-triggered reveals:** use `IntersectionObserver`. Reveal when 30% visible. 300ms fade + translateY.
- **Hover choreography:** card lifts (translateY -2px) + shadow grows + icon scales (1.05) + arrow translates (4px).
- **Page transitions:** View Transitions API. 300ms cross-fade.
- **Hero entrance:** 400-600ms. Headline fades in first, subheadline 100ms later, CTA 200ms later, visual 300ms later.

**All motion must respect `prefers-reduced-motion` (AP-14).**

## Brand register accessibility

Even though brand surfaces are expressive, accessibility is non-negotiable:

- ✅ All text passes WCAG AA contrast (4.5:1 body, 3:1 large)
- ✅ All interactive elements have `:focus-visible` rings
- ✅ All images have descriptive `alt` text
- ✅ All animations have `prefers-reduced-motion` fallback
- ✅ Dark mode is mandatory
- ✅ Touch targets ≥ 44px on mobile
- ✅ Semantic HTML (`<nav>`, `<main>`, `<section>`, `<h1>`-`<h6>`)
- ✅ Keyboard navigation works for all interactive elements
