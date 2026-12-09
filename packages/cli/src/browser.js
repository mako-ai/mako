import { spawn } from "node:child_process";

const DEFAULT_SETTLE_MS = 1000;

/**
 * Parse a single command entry from `$BROWSER` into `[cmd, args]`.
 * Supports optional arguments and `%s` URL substitution (defaulting to
 * appending `url` as the final argument).
 */
function parseBrowserEntry(entry, url) {
  const matches = entry.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const tokens = matches
    .map(tok => tok.replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const [cmd, ...rest] = tokens;
  let substituted = false;
  const args = rest.map(tok => {
    if (tok.includes("%s")) {
      substituted = true;
      return tok.replaceAll("%s", url);
    }
    return tok;
  });
  if (!substituted) args.push(url);
  return [cmd, args];
}

/**
 * Resolve browser opener candidate(s) for `url`.
 * Honors `$BROWSER` first on every platform (matching `gcloud` / `gh`), then
 * falls back to the platform opener when `$BROWSER` is unset or empty.
 */
export function resolveBrowserCommands(
  url,
  { env = process.env, platform = process.platform } = {},
) {
  const raw = typeof env?.BROWSER === "string" ? env.BROWSER.trim() : "";
  if (raw) {
    // Unix convention allows `:`-separated fallback browsers; on Windows `:` is
    // part of drive letters (`C:\...`), so split on `;` there.
    const sep = platform === "win32" ? ";" : ":";
    const candidates = raw
      .split(sep)
      .map(entry => parseBrowserEntry(entry, url))
      .filter(Boolean);
    if (candidates.length > 0) return candidates;
  }

  if (platform === "darwin") return [["open", [url]]];
  if (platform === "win32") return [["cmd", ["/c", "start", "", url]]];
  return [["xdg-open", [url]]];
}

function trySpawn(cmd, args, settleMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    let child;
    try {
      child = spawn(cmd, args, { stdio: "ignore", detached: true });
    } catch {
      finish(false);
      return;
    }

    const timer = setTimeout(() => {
      child.unref();
      finish(true);
    }, settleMs);
    timer.unref();

    child.once("error", () => finish(false));
    child.once("exit", (code, signal) => {
      finish(code === 0 && signal === null);
    });
  });
}

/**
 * Best-effort: open a URL in the user's browser; returns `false` on a spawn
 * error or non-zero exit within `settleMs` (~1 s).
 */
export async function openInBrowser(
  url,
  {
    env = process.env,
    platform = process.platform,
    settleMs = DEFAULT_SETTLE_MS,
  } = {},
) {
  const candidates = resolveBrowserCommands(url, { env, platform });
  for (const [cmd, args] of candidates) {
    if (await trySpawn(cmd, args, settleMs)) return true;
  }
  return false;
}
