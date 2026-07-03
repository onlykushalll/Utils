# States — The 8 Mandatory Component States

> Every interactive component must ship 8 states. This is the single most-violated rule in AI-generated UI. A component that ships only the default state is incomplete.

## The 8 states

| # | State | What it looks like | Common AI failure |
|---|---|---|---|
| 1 | Default | Resting state, normal styles | Usually present (the happy path) |
| 2 | Hover | Subtle bg change + cursor pointer + lift (`translateY(-2px)`) | Often missing on non-button elements |
| 3 | Focus | `:focus-visible` ring (2px offset, accent color) | Almost always missing or `outline: none` |
| 4 | Active | Pressed state, `scale(0.98)`, darker bg | Often missing |
| 5 | Disabled | Reduced opacity (50%), `cursor: not-allowed`, `aria-disabled` | Often just visual, not semantic |
| 6 | Empty | Copy + illustration + CTA | Almost always missing — renders nothing |
| 7 | Loading | Skeleton (not spinner) for >500ms operations | Often missing; or uses spinner for >500ms |
| 8 | Error | Copy + retry button + error code | Almost always missing — crashes or renders nothing |

(Bonus: **Success** state — confirmation after action completes. Often the same as Default with a temporary notification.)

## Implementation patterns

### Button (all 8 states)

```tsx
function Button({ children, disabled, loading, onClick }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled || loading}
      aria-disabled={disabled}
      aria-busy={loading}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-md px-4 py-2",
        "text-sm font-medium transition-all duration-150",
        "bg-accent text-accent-foreground",
        "hover:bg-accent-hover hover:-translate-y-0.5",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
        "active:scale-95 active:bg-accent-hover",
        "disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:translate-y-0",
        loading && "cursor-wait"
      )}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
}
```

### List / Table (empty, loading, error states)

```tsx
function UserList() {
  const { data, isLoading, isError, error, refetch } = useUsers();

  if (isLoading) return <UserListSkeleton />;
  if (isError) return <ErrorState error={error} onRetry={refetch} />;
  if (!data || data.length === 0) return <EmptyState />;

  return (
    <ul>
      {data.map(user => <UserListItem key={user.id} user={user} />)}
    </ul>
  );
}

function UserListSkeleton() {
  return (
    <ul className="space-y-2">
      {Array.from({ length: 5 }).map((_, i) => (
        <li key={i} className="flex items-center gap-3 p-3">
          <div className="h-10 w-10 rounded-full bg-muted animate-pulse" />
          <div className="flex-1 space-y-2">
            <div className="h-4 w-1/3 bg-muted animate-pulse rounded" />
            <div className="h-3 w-1/2 bg-muted animate-pulse rounded" />
          </div>
        </li>
      ))}
    </ul>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-center">
      <UsersIcon className="h-12 w-12 text-muted-foreground" />
      <h3 className="mt-4 text-lg font-semibold">No users yet</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        Users you invite will appear here.
      </p>
      <Button className="mt-4">
        <PlusIcon className="h-4 w-4" />
        Invite user
      </Button>
    </div>
  );
}

function ErrorState({ error, onRetry }) {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-center">
      <AlertCircleIcon className="h-12 w-12 text-destructive" />
      <h3 className="mt-4 text-lg font-semibold">Couldn't load users</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        {error.message || "Something went wrong. Please try again."}
      </p>
      {error.code && (
        <p className="mt-1 text-xs text-muted-foreground">Error: {error.code}</p>
      )}
      <Button onClick={onRetry} className="mt-4">
        <RefreshIcon className="h-4 w-4" />
        Try again
      </Button>
    </div>
  );
}
```

### Form input (all 8 states)

```tsx
function TextInput({ label, error, ...props }) {
  return (
    <div>
      <label htmlFor={props.id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        {...props}
        aria-invalid={!!error}
        aria-describedby={error ? `${props.id}-error` : undefined}
        className={cn(
          "mt-1 block w-full rounded-md border px-3 py-2 text-sm",
          "bg-background text-foreground",
          "border-border",
          "focus:outline-none focus:ring-2 focus:ring-accent focus:ring-offset-1",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          "placeholder:text-muted-foreground",
          error && "border-destructive focus:ring-destructive"
        )}
      />
      {error && (
        <p id={`${props.id}-error`} role="alert" className="mt-1 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
```

### Card (hover + focus states)

```tsx
function Card({ children, onClick }) {
  const Component = onClick ? 'button' : 'div';
  return (
    <Component
      onClick={onClick}
      className={cn(
        "rounded-lg border border-border bg-surface p-6 text-left",
        "transition-all duration-150",
        onClick && "cursor-pointer hover:-translate-y-0.5 hover:shadow-md",
        onClick && "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
        onClick && "active:translate-y-0"
      )}
    >
      {children}
    </Component>
  );
}
```

## Loading: skeleton vs spinner

| Operation duration | Use |
|---|---|
| < 200ms | Nothing (instant) |
| 200-500ms | Spinner (small, inline) |
| > 500ms | Skeleton (gray placeholder that pulses) |
| Indeterminate, long | Skeleton + progress text ("Loading 1,234 items...") |

**Why skeleton over spinner:** Spinners say "wait" but give no sense of what's coming or how long. Skeletons show the shape of the content, reducing perceived wait time and preventing layout shift when content loads.

## Empty state requirements

Every empty state must have:

1. **Headline** — clear and specific ("No users yet", not "No data")
2. **Supportive sentence** — explain why it's empty and what to do ("Users you invite will appear here")
3. **CTA** — the next action ("Invite user" button)
4. **Optional illustration** — icon or image, but not required

**Forbidden:**
- ❌ "No data" / "No items found" / "Nothing here" (AP-17)
- ❌ Empty space with no explanation
- ❌ Error message disguised as empty state ("Failed to load" is an error, not empty)

## Error state requirements

Every error state must have:

1. **Clear headline** — what went wrong ("Couldn't load users", not "Error")
2. **Explanation** — in plain language, not technical jargon ("Something went wrong. Please try again.")
3. **Error code** (optional but helpful) — for debugging ("Error: NETWORK_TIMEOUT")
4. **Retry button** — let the user try again
5. **Alternative** (if retry won't help) — contact support link, go back button, etc.

**Forbidden:**
- ❌ Generic "Error" message
- ❌ Stack traces in the UI (show to developers, not users)
- ❌ No retry option
- ❌ Crashing the component (always render something)

## Success state

After a successful action, show a brief confirmation:

```tsx
// Toast notification (preferred for non-critical actions)
toast.success("User invited");

// Inline confirmation (for critical actions)
<Card>
  <CheckCircleIcon className="h-8 w-8 text-green-500" />
  <h3>Payment successful</h3>
  <p>Your subscription is now active.</p>
</Card>
```

**Don't:** Show a success state that requires dismissal for trivial actions (saving a draft). Use a subtle toast instead.
