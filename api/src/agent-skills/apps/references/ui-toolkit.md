# UI toolkit: Tailwind v4 + shadcn/ui in a Mako app

> Start from the house kit: `@makoai/app-sdk/ui` (+ `ui.css`) already covers
> page header, cards, KPI tiles, buttons, the multi-select filter, the
> freshness badge, the refresh-all button and the data table, in the house
> style. Reach for
> shadcn below only for what the kit does not have — and map it onto the
> SDK's tokens, never onto a pasted palette.

Apps are ordinary Vite projects, so the standard modern React toolkit works —
no CDN tricks. This is the proven setup (first shipped in
`event-reconciliation-explorer`, 2026-08).

## Install

```bash
pnpm add -D tailwindcss @tailwindcss/vite
pnpm add clsx tailwind-merge class-variance-authority lucide-react
```

`vite.config.ts` — add the plugin and the `@/` alias (keep `makoData()`):

```ts
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
// plugins: [react(), tailwindcss(), makoData()],
// resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
```

`tsconfig.json` compilerOptions: `"baseUrl": ".", "paths": { "@/*": ["./src/*"] }`.

## Theme: map Tailwind onto the SDK's tokens

The SDK injects `--background`, `--card`, `--muted-foreground`, `--chart-1…5`,
`--radius`, … as complete color values in light AND dark. Never redefine them —
map them, and the app follows the host theme for free. `src/index.css`:

```css
@import "tailwindcss";

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --color-card: var(--card);
  --color-card-foreground: var(--card-foreground);
  --color-popover: var(--popover);
  --color-popover-foreground: var(--popover-foreground);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary);
  --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted);
  --color-muted-foreground: var(--muted-foreground);
  --color-accent: var(--accent);
  --color-accent-foreground: var(--accent-foreground);
  --color-destructive: var(--destructive);
  --color-border: var(--border);
  --color-input: var(--input);
  --color-ring: var(--ring);
  --color-chart-1: var(--chart-1);
  --color-chart-2: var(--chart-2);
  --color-chart-3: var(--chart-3);
  --color-chart-4: var(--chart-4);
  --color-chart-5: var(--chart-5);
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
}

@layer base {
  * { @apply border-border outline-ring/50; }
  body { @apply bg-background text-foreground antialiased; }
}
```

Cursor: `@makoai/app-sdk/ui.css` (SDK ≥ 2.18) gives every enabled button,
tab, option and Radix menu item a pointer, unlayered so it beats shadcn's
`cursor-default`. Don't add a cursor rule in `@layer base`: Tailwind's
utilities win over it.

Import it once from `main.tsx` (`import "./index.css"`).

## shadcn/ui

Current shadcn components pass refs as props — they need **React 19**
(`pnpm add react@^19 react-dom@^19 && pnpm add -D @types/react@^19 @types/react-dom@^19`;
the SDK's peer range allows it). Under React 18 a `PopoverTrigger asChild`
cannot anchor and fails silently.

Write `components.json` at the app root, then add components with the CLI:

```json
{
  "$schema": "https://ui.shadcn.com/schema.json",
  "style": "new-york", "rsc": false, "tsx": true,
  "tailwind": { "config": "", "css": "src/index.css", "baseColor": "neutral", "cssVariables": true, "prefix": "" },
  "aliases": { "components": "@/components", "utils": "@/lib/utils", "ui": "@/components/ui", "lib": "@/lib", "hooks": "@/hooks" },
  "iconLibrary": "lucide"
}
```

```bash
npx shadcn@latest add button card popover tabs dropdown-menu checkbox calendar
```

The CLI writes `src/components/ui/*` and installs what it needs (`radix-ui`,
`react-day-picker@10` for calendar). `src/lib/utils.ts` is the usual
`cn = twMerge(clsx(...))`.

Because the theme block above maps shadcn's expected token names onto the
SDK's, generated components are correctly themed with zero edits.

## Tables: use DataTable

Every list of rows (customers, renewals, deals) is the kit's `DataTable`
(`@makoai/app-sdk/ui`, SDK ≥ 2.11; README "Data tables"). Do not hand-roll a
`<table>` or a shadcn table for it. The rules it encodes:

- **Paginate, never cap.** Show every row across pages (25 / 50 / 100 per
  page, default 50). A `LIMIT 100` or `.slice(0, 200)` hides rows and makes the
  title's count wrong.
- **Sticky header, pinned name column.** Put the row's identity first and set
  `sticky: true` on it. Long values ellipsize at the column's width with the
  full value on hover.
- **Give every column a width.** The table must not reflow when sorting,
  filtering or paging. Set `width` on each column (px or a CSS length) sized
  for its real values, or rely on the defaults (numbers 96px, `date: true`
  110px, the first column 240px, other text 140px). Mark the column that
  should take spare room `grow: true` (default: the first). Never size a
  column from the rows on screen.
- **Fill the height.** A list that is the page's main content gets `fill` and
  sits in a `100dvh` flex column, so the body scrolls and the pager stays in
  view. A secondary table keeps the default 70vh scroll box.
- **Every column sorts.** `value(row)` returns the raw number or string, never
  formatted text: "€1,200" sorts wrong. `render(row)` formats. Numbers get
  `num: true`. Pick a `defaultSort` that answers the card's question (largest
  MRR, longest wait).
- **CSV export.** Set `exportFilename`. It downloads every row as sorted, in
  Mako and out. Give level or code columns a readable `csv(row)` and drop
  link-only columns with `csv: false`. Dates export as `YYYY-MM-DD`.
- **Reset on filters.** Pass the filter state as `resetKey` (`resetKey={{ q,
  owners }}`). A filter change goes back to page 1. A data refresh keeps the
  page.
- **Empty state.** Pass `empty` with a sentence that names the filters ("No
  customers match these filters."). Never render an empty table body.
- **Links under the name.** Links to Close, Stripe or the CRM go under the name
  in the pinned cell (small, 12px) or in an unsortable last column. Use
  `onRowClick` only for a detail sheet. Links inside a clickable row keep their
  own click.
- **URL state.** When the view is shareable, keep `sort` and `page` in the URL
  with the SDK's `useSearchParams` and pass them as controlled props (`sort` +
  `onSortChange`, `page` + `onPageChange`).
- **Title is the takeaway.** The card title states the count and the finding
  ("41 customers not onboarded, 12 of them paid over 30 days ago"), and the
  footer repeats the count with the `noun`.

## Native `<select>`: the SDK base styles it

macOS draws the native dropdown arrow flush against the right border. Since
SDK 2.11.1, `ui.css` styles every single-line `<select>` like the MultiSelect
trigger: 32px tall, 14px text, a chevron in the `--muted-foreground` token
10px in from the right edge, 28px of right padding, hover and focus rings,
dark mode from the tokens. It stays a native select, so keyboard and screen
readers keep working. The rule sits in `@layer base`: any app CSS or Tailwind
utility overrides it.

- Do not strip it with `appearance: none` (or a `padding` shorthand that drops
  the 28px) unless you draw your own arrow at least 10px from the right edge.
- In Tailwind apps prefer shadcn `Select`. A select with `appearance-none` in
  its classes (shadcn `NativeSelect`) draws its own arrow and the base leaves
  it alone.
- `[multiple]` and `[size]` list boxes keep the native look.

## Filter controls: the dropdown pattern

Use the kit's `MultiSelect` (`@makoai/app-sdk/ui`) — it is this pattern,
already built. The shadcn recipe below is for an app that has its own
shadcn setup and needs a variant the kit does not offer.

From SDK 2.17 the kit owns the All rule. Don't wrap `MultiSelect` with your
own All logic, and don't override `.mk-ms-*` classes to change its trigger.

- Pass `[]` or every value for "All". From SDK 2.20 every row is ticked
  under All; unticking one leaves All partial (–); a click on a full All
  unticks every row (a draft that emits nothing, trigger "None"); a click on
  a partial All ticks every row.
- Trees (options with `children`, e.g. Traffic › Crawlers › OpenAI): use
  `FilterMenu` from `@makoai/app-sdk/menu`. It is the apps' former
  NestedFilterMenu on stock shadcn `DropdownMenu`: a group opens as a hover
  submenu that starts with "All <group>", each row has an "Only" action,
  and the All rule is the one above. To fold several dimensions into one
  toolbar dropdown (e.g. `Request`, `Caller`, `Response`), use
  `FilterGroupMenu` from `@makoai/app-sdk/menu` (2.33): each row gets a
  tri-state checkbox, flush-right muted value, hover `Clear`, and a hover
  submenu backed by `FilterMenuItems` (or custom `renderItems`). For custom
  menus or a phone sheet, render `FilterMenuItems` directly (`drill` / `root`
  open a group in place on a phone). Never copy a NestedFilterMenu, a
  combined toolbar `DropdownMenuSub` wrapper, a DropdownMenu or a Checkbox
  into an app. `filterToParam` / `filterFromParam` / `filterText` /
  `filterLeaves` (from `/ui`) replace `nestedfilter.ts`. The app's CSS
  needs `@source "../node_modules/@makoai/app-sdk/menu";` so Tailwind
  sees the menu's classes.
- The trigger reads the All label, the one label, "N selected" (flat;
  `formatMany` changes it) or the picked parts (tree), at a fixed width.
- One dropdown open at a time. Kit popovers close each other. A Radix menu
  calls `closePopovers()` from `@makoai/app-sdk/ui` in
  `onOpenChange={o => o && closePopovers()}`, with `modal={false}`.
- Ticks are white on `--brand` from SDK 2.18. Don't override `.mk-ms-box`.
- `MultiSelect` can sit inside a `<label>` from SDK 2.18.
- An app-side menu renders `FilterItems`, so its rows tick like the kit's.

Multi-select filters (countries, teams, …) are a `DropdownMenu`, not a chip
row: trigger shows the selection summary (`All countries` / `FR, CH`), the
menu has an **All** row, then one row per value — `Checkbox` on the left,
label, and an **only** button on the right (visible on row hover) that solos
the value. Keep the menu open across toggles with
`onSelect={(e) => e.preventDefault()}`; the only-button stops propagation:

```tsx
<DropdownMenuItem className="group/row gap-2 text-xs"
    onSelect={(e) => { e.preventDefault(); toggle(value); }}>
  <Checkbox checked={selected.includes(value)} /> {/* the kit Checkbox */}
  <span className="flex-1">{label}</span>
  <button type="button"
      className="invisible rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground hover:bg-background hover:text-foreground group-hover/row:visible"
      onClick={(e) => { e.stopPropagation(); solo(value); }}>
    only
  </button>
</DropdownMenuItem>
```

Semantics that make it feel right: under All every row is unticked and a
click picks only that row; unchecking the last value re-selects all (an empty
filter means "everything", never "nothing"). Persist selections in URL params so views are
shareable.

## Migrating a v1 (CDN-runtime) app

Delete the runtime-injected CSS string and any `<link>`/`<script>` to
unpkg/CDN, move styles to Tailwind utilities, and replace hand-rolled
popovers/segmented controls with shadcn `Popover` / `Tabs`. Keep custom SVG
charts if they are good — restyle their HTML tooltips with utilities. Then
`pnpm exec tsc -b && pnpm build` must both pass.

## shadcn components and times (SDK 2.21)

- Stock shadcn comes from `@makoai/app-sdk/components` (Badge, Button,
  Card, Dialog, Input, Popover, Separator, Skeleton, Tabs, Tooltip,
  DropdownMenu, Checkbox) and `@makoai/app-sdk/menu` (FilterMenu). The app's
  CSS imports `@makoai/app-sdk/tailwind.css` after Tailwind. Never write a
  `src/components/ui/` copy; never re-implement a component's hover,
  keyboard or focus behaviour.
- Instants: `formatTime(value)`, viewer's zone with its label. Day buckets:
  `formatDate(day)`, never shifted. Keys: `toDayKey(value)`. No `getUTC*`,
  `timeZone: "UTC"` or `toISOString().slice` in display code.
- `npx mako-app-lint` in the app folder checks both rules before a commit.

