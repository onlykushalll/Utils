# Product Register — Dashboards, Admin Tools, Internal Apps

> The product register is for surfaces where the goal is to help the user accomplish a task efficiently. Dashboards, admin panels, internal tools, settings pages. This is where density is higher, motion is subtler, and the aesthetic is more restrained than the brand register.

## When to use the product register

| Surface | Use product register? |
|---|---|
| Dashboard | ✅ Yes |
| Admin tool | ✅ Yes |
| Internal app | ✅ Yes |
| Settings page | ✅ Yes |
| Data table | ✅ Yes |
| Form (settings, admin) | ✅ Yes |
| Inbox / messaging | ✅ Yes |
| Analytics / reports | ✅ Yes |
| Landing page | ❌ No — use brand register |
| Marketing page | ❌ No — use brand register |
| Hero section | ❌ No — use brand register |

## Product register characteristics

- **Variance:** 2-4 (lower than brand's 4-8). Uniform components, strict grid, predictable layout.
- **Motion:** 2-3 (subtler than brand's 5-7). Only interaction feedback (hover, focus, press), no entrance animations.
- **Density:** 6-9 (higher than brand's 3-5). More elements per screen, smaller type, data-heavy.
- **Type scale:** Smaller (body 14-15px, section headings 20px). Less dramatic contrast.
- **Color:** Restrained. Monochrome base + 1 accent + semantic colors (success/warning/error). No gradients.
- **Imagery:** Minimal. Icons (Lucide), data visualizations, screenshots. No decorative images.

## Product register rules

### Do
- ✅ Use Swiss Minimal aesthetic (see `aesthetics.md`) — it is the default for product surfaces
- ✅ Prioritize information density over visual interest
- ✅ Use data tables with sorting, filtering, pagination
- ✅ Use consistent component patterns (same button, same input, same card everywhere)
- ✅ Use icons (Lucide) for visual scanning — 16-20px, `currentColor`
- ✅ Use subtle motion (150ms hover, no entrance animations)
- ✅ Use keyboard shortcuts (cmd+K for command palette, / for search)
- ✅ Use empty/loading/error states for every data-bound component (see `states.md`)
- ✅ Use skeleton loaders for >500ms operations
- ✅ Use toast notifications for action confirmations

### Don't
- ❌ Decorative animations (entrance, scroll-triggered, parallax)
- ❌ Full-bleed images
- ❌ Large hero text (>32px is too big for a dashboard)
- ❌ More than 2 font families
- ❌ Gradients (anywhere)
- ❌ Glassmorphism
- ❌ Bento grids (use strict data grids instead)
- ❌ Count-up animations for stats (just show the number)
- ❌ Auto-refreshing data without user control (or at least a visible "last updated" timestamp)
- ❌ Modal overlays for content that could be inline

## Product register layout patterns

### Dashboard layout

```
┌─────────────────────────────────────────────┐
│ Nav bar (sticky)                             │
├──────────┬──────────────────────────────────┤
│          │                                  │
│ Sidebar  │  Main content area               │
│ (nav)    │                                  │
│          │  - Page header (title + actions) │
│          │  - KPI cards (2-4)               │
│          │  - Chart / data table            │
│          │  - Activity feed / list          │
│          │                                  │
├──────────┴──────────────────────────────────┤
│ (optional footer)                            │
└─────────────────────────────────────────────┘
```

**Sidebar:** 240-280px wide, collapsible to 64px (icons only). Sticky.
**Main content:** 100% minus sidebar. Max width 1280-1536px.
**Page header:** title + subtitle + primary action button.
**KPI cards:** 2-4 cards in a row. Each: label + big number + delta (▲/▼).
**Chart:** 2x height of KPI cards. Full width.
**Data table:** sortable columns, row hover, row click → detail view.

### Data table pattern

```tsx
function DataTable({ data, columns }) {
  if (data.length === 0) return <EmptyState />;

  return (
    <div className="rounded-lg border border-border">
      <table className="w-full">
        <thead>
          <tr className="border-b border-border bg-surface-2">
            {columns.map(col => (
              <th key={col.key} className="px-4 py-3 text-left text-sm font-medium">
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {data.map(row => (
            <tr key={row.id} className="hover:bg-surface-2 transition-colors">
              {columns.map(col => (
                <td key={col.key} className="px-4 py-3 text-sm">
                  {col.render ? col.render(row[col.key], row) : row[col.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
```

**Rules:**
- Use `divide-y divide-border` (single border between rows), not `border-t border-b` on every row (AP-23)
- Row hover: subtle bg change (`bg-surface-2`), no lift, no shadow
- Sortable columns: click header to sort, show sort indicator (▲/▼)
- Pagination: at bottom, "Showing 1-10 of 234" + prev/next buttons
- Row click: navigate to detail view (or expand inline)
- Empty state: see `states.md`

### Form pattern

```tsx
function SettingsForm() {
  return (
    <form className="space-y-6 max-w-2xl">
      <section>
        <h2 className="text-lg font-semibold">Account</h2>
        <p className="text-sm text-muted-foreground">Manage your account settings.</p>
        <div className="mt-4 space-y-4">
          <TextInput label="Name" defaultValue="John Doe" />
          <TextInput label="Email" type="email" defaultValue="john@example.com" />
        </div>
      </section>

      <section>
        <h2 className="text-lg font-semibold">Notifications</h2>
        <p className="text-sm text-muted-foreground">Choose what you want to be notified about.</p>
        <div className="mt-4 space-y-4">
          <Toggle label="Email notifications" defaultChecked />
          <Toggle label="Push notifications" />
        </div>
      </section>

      <div className="flex justify-end gap-2">
        <Button variant="outline">Cancel</Button>
        <Button>Save changes</Button>
      </div>
    </form>
  );
}
```

**Rules:**
- Form width: `max-w-2xl` (672px). Don't make forms full-width.
- Group related fields in `<section>` with heading.
- Labels above inputs (not left-aligned — better for mobile).
- Help text below input (not as tooltip).
- Submit button: bottom-right. Cancel button: left of submit.
- Show validation errors inline (below input, in red, with `role="alert"`).

### Command palette pattern

```tsx
function CommandPalette() {
  return (
    <Dialog>
      <Command>
        <CommandInput placeholder="Search commands..." />
        <CommandList>
          <CommandGroup heading="Actions">
            <CommandItem>Create new user</CommandItem>
            <CommandItem>Export data</CommandItem>
          </CommandGroup>
          <CommandGroup heading="Navigation">
            <CommandItem>Go to settings</CommandItem>
            <CommandItem>Go to dashboard</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </Dialog>
  );
}
```

**Trigger:** `cmd+K` (Mac) / `ctrl+K` (Windows).
**Use cmdk library** (Vercel) or Radix UI Command primitive.

## Product register component rules

### Buttons
- Default: `h-9 px-4 text-sm font-medium rounded-md`
- Primary CTA: `h-10 px-6`
- Icon button: `h-9 w-9` (44px minimum touch target on mobile)
- Ghost: no bg, no border, hover bg-surface-2
- Destructive: `text-destructive` (red)
- Disabled: `opacity-50 cursor-not-allowed aria-disabled`

### Inputs
- Default: `h-9 px-3 text-sm rounded-md border`
- With icon: `pl-9` (icon at left)
- Error: `border-destructive`
- Focus: `ring-2 ring-accent ring-offset-1`

### Cards
- `rounded-lg border border-border bg-surface p-6`
- No shadow by default. Add `shadow-sm` on hover (only for clickable cards).
- Card header: title + description + optional action
- Card body: content
- Card footer: actions (right-aligned)

### Badges
- `h-5 px-2 text-xs font-medium rounded-full`
- Variants: default (gray), success (green), warning (yellow), error (red)
- Use for status indicators, not for decoration

### Tooltips
- Use Radix UI Tooltip primitive
- `delayDuration={200}` (200ms before show)
- `side="top"` (default), `align="center"`
- Content: short text (1-2 lines). Not for complex content.

## Product register accessibility

- ✅ Keyboard navigation for everything (Tab, Enter, Escape, Arrow keys)
- ✅ `cmd+K` for command palette
- ✅ `?` for keyboard shortcuts help
- ✅ Skip-to-content link (visually hidden, visible on focus)
- ✅ ARIA live regions for dynamic content updates
- ✅ `aria-busy` on loading components
- ✅ `aria-expanded` on collapsible elements
- ✅ Focus trap in modals
- ✅ Focus restoration when modal closes
