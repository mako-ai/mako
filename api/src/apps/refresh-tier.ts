/**
 * Refresh tiers for Apps data bindings (`critical` | `standard` | `low`).
 *
 * Declared per binding via `-- tier: <tier>` SQL front matter or per app via
 * `refreshTier` (alias `refresh_tier`) in `mako.json`. Precedence:
 *   binding.tier > mako.json refreshTier > "standard"
 *
 * Invalid values are ignored safely so malformed metadata never breaks a build.
 */

export const REFRESH_TIERS = ["critical", "standard", "low"] as const;

export type RefreshTier = (typeof REFRESH_TIERS)[number];

export const DEFAULT_REFRESH_TIER: RefreshTier = "standard";

/**
 * Parse a refresh tier value case-insensitively, trimming whitespace.
 * Returns `undefined` for missing or invalid values so bad metadata never
 * breaks a build or index sync.
 */
export function parseRefreshTier(raw: unknown): RefreshTier | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "critical" ||
    normalized === "standard" ||
    normalized === "low"
  ) {
    return normalized;
  }
  return undefined;
}

/**
 * Resolve the effective refresh tier for a binding materialization:
 *   binding.tier ?? appRefreshTier ?? "standard"
 */
export function resolveRefreshTier(input: {
  bindingTier?: RefreshTier;
  appRefreshTier?: RefreshTier;
}): RefreshTier {
  return input.bindingTier ?? input.appRefreshTier ?? DEFAULT_REFRESH_TIER;
}
