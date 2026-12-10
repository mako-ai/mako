// FilterGroupMenu: a multi-filter dropdown built on stock shadcn DropdownMenu
// and FilterMenuItems. Replaces the apps' hand-rolled combined toolbar menus
// (web-performance, hasura-performance, lead-client-completion, …):
// - Trigger: fixed-width or flexible `mk-ms-trigger`, summary of narrowed
//   filters (or allLabel), active-changed count pill, caret.
// - Level-1 rows: one hover submenu per dimension. Option-backed rows (and
//   clearable custom rows) show a tri-state checkbox (tick = All, dash =
//   narrowed; clicking the dash resets), flush-right muted value next to the
//   chevron (overriding shadcn SubTrigger's ml-auto on the chevron via
//   .mk-fgm-row), and a hover "Clear" action when changed.
// - Submenus: FilterMenuItems automatically for option-backed rows (nested
//   trees, hover "Only", tri-state All), or custom renderItems() for controls
//   like Range / Bucket / radio groups.
import * as React from "react";
import { ChevronDown } from "lucide-react";
import { closePopovers, filterLeaves, filterNormalize, filterText, filterToParam } from "../ui.js";
import { localeStrings, type FilterLabels } from "../locale.js";
import { Checkbox } from "./checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import { FilterMenuItems, type FilterMenuOption } from "./filter-menu";
import { cn } from "./utils";

export interface FilterGroupItemBase {
  /** Stable React key (defaults to `label`). */
  id?: string;
  /** Row label shown on the left (e.g. "Engine", "Operation", "Range"). */
  label: string;
  /** Disables the row and prevents opening its submenu. */
  disabled?: boolean;
  /** Hover title on the row (e.g. why a filter is disabled, or full detail). */
  title?: string;
  /** Extra classes on this item's DropdownMenuSubContent. */
  contentClassName?: string;
  /**
   * Whether this item counts toward the trigger's changed-count pill.
   * For option-backed items, defaults to whether normalized `selected` differs
   * from `defaults` (or is non-empty when `defaults` is omitted).
   */
  changed?: boolean;
  /**
   * Whether this item's value joins into the trigger's summary text.
   * For option-backed items, defaults to `selected.length > 0` (normalized).
   * For custom items, defaults to `Boolean(changed)`.
   */
  narrows?: boolean;
  /** Override the muted value shown on the right of the row (and in the trigger summary). */
  value?: string;
  /**
   * Custom reset handler. For option-backed items, defaults to resetting to
   * `defaults` (or All when `defaults` is omitted) unless `clearable: false`.
   */
  onClear?: () => void;
  /** Set false to hide the level-1 checkbox and hover Clear pill. */
  clearable?: boolean;
}

export interface FilterGroupOptionsItem extends FilterGroupItemBase {
  /** Flat or nested options rendered with FilterMenuItems in the hover submenu. */
  options: FilterMenuOption[];
  /** Picked leaf values; [] (or every leaf) = All. */
  selected?: readonly string[];
  onChange: (selected: string[]) => void;
  /** First row and unfiltered value text (e.g. "All engines"). Default `labels.all`. */
  allLabel?: string;
  /** Default selection; when set, `changed` compares against it and Clear resets to it. */
  defaults?: readonly string[];
  /** What All emits: [] (default) or every leaf value (false). */
  emptyMeansAll?: boolean;
  /** Format for multiple selected values in a flat list (e.g. `n => `${n} countries``). */
  formatMany?: (n: number) => string;
  renderItems?: undefined;
}

export interface FilterGroupCustomItem extends FilterGroupItemBase {
  /** Renders the rows inside DropdownMenuSubContent (e.g. radio items or Range/Bucket pickers). */
  renderItems: () => React.ReactNode;
  /** Muted value shown on the right of the row (e.g. "48 hours"). */
  value: string;
  options?: undefined;
}

export type FilterGroupItem = FilterGroupOptionsItem | FilterGroupCustomItem;

export interface FilterGroupMenuProps {
  /** Accessible name and default menu heading (e.g. "Request", "Caller", "Response"). */
  label: string;
  /** Trigger text when no item narrows the group (e.g. "All requests"). Default `labels.all`. */
  allLabel?: string;
  /** Menu heading above the rows; defaults to `label`. Pass `null` or `""` to omit. */
  heading?: string | null;
  /** The filters inside this group, each rendered as a hover submenu row. */
  items: readonly FilterGroupItem[];
  /** Override the trigger's summary text (e.g. `"48 hours · 15 min"` for a Time group). */
  summary?: string;
  /** Override the trigger's hover title tooltip (defaults to `label: value` lines). */
  title?: string;
  /** Show the active-changed count pill on the trigger when > 0. Default `true`. */
  showCount?: boolean;
  /** Fixed-width or extra classes on the trigger button (`mk-ms-trigger`). */
  triggerClassName?: string;
  /** Extra classes on the root DropdownMenuContent. */
  contentClassName?: string;
  /** Menu alignment against the trigger. Default `"start"`. */
  align?: "start" | "center" | "end";
  /** Disables the group trigger. */
  disabled?: boolean;
  /** Radix DropdownMenu `modal` prop. */
  modal?: boolean;
  /** BCP 47 locale tag (e.g. `"fr-CH"`): translates All, Only, Clear, "All <group>", "N selected". */
  locale?: string;
  /** Override single texts on top of `locale`. */
  labels?: Partial<FilterLabels>;
  /** Called when the menu opens or closes. */
  onOpenChange?: (open: boolean) => void;
}

const isOptionsItem = (item: FilterGroupItem): item is FilterGroupOptionsItem => item.options != null;

/**
 * Multi-dimension filter dropdown: one trigger over a list of hover-submenu
 * filter rows, each backed by FilterMenuItems or custom submenu items.
 */
export function FilterGroupMenu(props: FilterGroupMenuProps) {
  const L = localeStrings("filter", props.locale, props.labels);
  const allLabel = props.allLabel ?? L.all;
  const heading = props.heading === undefined ? props.label : props.heading;

  const resolved = props.items.map(item => {
    if (isOptionsItem(item)) {
      const selected = filterNormalize(item.options, item.selected ?? []);
      const itemAll = item.allLabel ?? L.all;
      const value = item.value ?? filterText(item.options, selected, itemAll, item.formatMany ?? L.many);
      const narrows = item.narrows ?? (!item.disabled && selected.length > 0);
      const changed =
        item.changed ??
        (!item.disabled && (item.defaults != null ? filterToParam(item.options, selected, item.defaults) !== "" : selected.length > 0));
      const emitAll = () => item.onChange(item.emptyMeansAll === false ? filterLeaves(item.options) : []);
      const resetToDefault = () => {
        if (item.onClear) return item.onClear();
        if (item.defaults != null) {
          const def = filterNormalize(item.options, item.defaults);
          item.onChange(def.length ? def : item.emptyMeansAll === false ? filterLeaves(item.options) : []);
          return;
        }
        emitAll();
      };
      const hasBox = item.clearable !== false;
      const boxClick = () => {
        if (item.disabled) return;
        if (narrows) {
          if (item.onClear) item.onClear();
          else emitAll();
        }
      };
      return {
        item,
        isOptions: true as const,
        selected,
        itemAll,
        value,
        narrows,
        changed,
        hasBox,
        partial: !item.disabled && narrows,
        boxClick,
        onClear: resetToDefault,
      };
    }

    const changed = item.changed ?? false;
    const narrows = item.narrows ?? (!item.disabled && changed);
    const hasBox = item.clearable !== false && item.onClear != null;
    const onClear = () => {
      if (!item.disabled) item.onClear?.();
    };
    return {
      item,
      isOptions: false as const,
      selected: [] as string[],
      itemAll: L.all,
      value: item.value,
      narrows,
      changed,
      hasBox,
      partial: !item.disabled && changed,
      boxClick: () => {
        if (!item.disabled && changed) item.onClear?.();
      },
      onClear,
    };
  });

  const text = props.summary ?? (resolved.filter(r => r.narrows).map(r => r.value).join(" · ") || allLabel);
  const changedCount = resolved.filter(r => r.changed).length;
  const tooltip = props.title ?? resolved.map(r => `${r.item.label}: ${r.value}`).join("\n");

  return (
    <DropdownMenu
      modal={props.modal}
      onOpenChange={open => {
        if (open) closePopovers();
        props.onOpenChange?.(open);
      }}
    >
      <DropdownMenuTrigger asChild disabled={props.disabled}>
        <button
          type="button"
          className={cn("mk-ms-trigger mk-fgm-trigger", props.triggerClassName)}
          aria-label={props.label}
          title={tooltip}
        >
          <span className="mk-fgm-value">{text}</span>
          {props.showCount !== false && changedCount > 0 && (
            <span className="mk-fgm-count" aria-hidden>
              {changedCount}
            </span>
          )}
          <ChevronDown className="mk-ms-caret" size={16} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={props.align ?? "start"} className={cn("min-w-64", props.contentClassName)}>
        {heading ? <DropdownMenuLabel className="mk-fgm-heading">{heading}</DropdownMenuLabel> : null}
        {resolved.map(r => {
          const { item } = r;
          const key = item.id ?? item.label;
          return (
            <DropdownMenuSub key={key}>
              <DropdownMenuSubTrigger
                className="mk-fgm-row mk-fm-row cursor-pointer gap-2 pl-2"
                disabled={item.disabled}
                title={item.title}
              >
                {r.hasBox && (
                  <span
                    role="checkbox"
                    aria-checked={r.partial ? "mixed" : true}
                    aria-label={r.partial ? `${L.clear} ${item.label}` : r.itemAll}
                    aria-disabled={item.disabled || undefined}
                    className="flex"
                    onClick={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      r.boxClick();
                    }}
                    onPointerUp={e => e.stopPropagation()}
                  >
                    <Checkbox checked={r.partial ? "indeterminate" : true} tabIndex={-1} aria-hidden className="pointer-events-none" />
                  </span>
                )}
                <span className="mk-fgm-name">{item.label}</span>
                {r.hasBox && !item.disabled && r.changed && (
                  <span
                    role="button"
                    tabIndex={-1}
                    className="mk-fm-only"
                    onClick={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      r.onClear();
                    }}
                    onPointerUp={e => e.stopPropagation()}
                  >
                    {L.clear}
                  </span>
                )}
                <span className="mk-fgm-val" title={r.value}>
                  {r.value}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className={cn("max-h-[70vh] min-w-52 overflow-y-auto", item.contentClassName)}>
                {r.isOptions ? (
                  <FilterMenuItems
                    locale={props.locale}
                    labels={props.labels}
                    options={r.item.options}
                    selected={r.selected}
                    onChange={r.item.onChange}
                    allLabel={r.itemAll}
                    emptyMeansAll={r.item.emptyMeansAll}
                  />
                ) : (
                  r.item.renderItems()
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
