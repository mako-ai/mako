/**
 * Pure utility helpers for analysing and transforming SQL query strings.
 *
 * These functions are intentionally free of external dependencies so that they
 * can be unit-tested in isolation without pulling in database drivers,
 * Mongoose, or any other heavyweight module.
 */

/**
 * Scan a SQL string and return the position of the first top-level match of
 * the given keyword regex, or -1 if none found.  "Top-level" means the match
 * is NOT inside parenthesized sub-expressions (subqueries, function calls),
 * single-quoted string literals, double-quoted SQL identifiers, line comments
 * (`-- …`), or block comments ({@literal /* … * /}).
 *
 * @param query          The SQL query string to scan.
 * @param anchoredPattern A case-insensitive regex anchored with `^` that will
 *                        be tested against the remainder of the string at each
 *                        candidate position (e.g. `/^WHERE\b/i`).
 */
export function findTopLevelKeyword(
  query: string,
  anchoredPattern: RegExp,
): number {
  let depth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  const len = query.length;

  for (let i = 0; i < len; i++) {
    const ch = query[i];

    // Handle single-quoted SQL strings ('' is the escape for a literal quote)
    if (ch === "'" && !inDoubleQuote) {
      if (inSingleQuote) {
        if (i + 1 < len && query[i + 1] === "'") {
          i++; // skip escaped ''
        } else {
          inSingleQuote = false;
        }
      } else {
        inSingleQuote = true;
      }
      continue;
    }

    if (inSingleQuote) {
      if (ch === "\\" && i + 1 < len) i++;
      continue;
    }

    // Handle double-quoted SQL identifiers ("" is the escape for a literal
    // double-quote inside an identifier, e.g. "col""name")
    if (ch === '"') {
      if (inDoubleQuote) {
        if (i + 1 < len && query[i + 1] === '"') {
          i++; // skip escaped ""
        } else {
          inDoubleQuote = false;
        }
      } else {
        inDoubleQuote = true;
      }
      continue;
    }

    if (inDoubleQuote) {
      if (ch === "\\" && i + 1 < len) i++;
      continue;
    }

    // Handle line comments: -- through end of line
    if (ch === "-" && i + 1 < len && query[i + 1] === "-") {
      const newlinePos = query.indexOf("\n", i + 2);
      if (newlinePos === -1) {
        // Comment extends to end of string; no more tokens to find
        return -1;
      }
      i = newlinePos; // loop increment will advance past the newline
      continue;
    }

    // Handle block comments: /* ... */
    if (ch === "/" && i + 1 < len && query[i + 1] === "*") {
      const closePos = query.indexOf("*/", i + 2);
      if (closePos === -1) {
        // Unclosed block comment extends to end of string
        return -1;
      }
      i = closePos + 1; // position on the '/', loop increment moves past it
      continue;
    }

    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    // Only consider keywords at the outermost level
    if (depth > 0) continue;

    // Word-boundary check: the previous character must not be a word character
    if (i > 0 && /\w/.test(query[i - 1])) continue;

    // Test the anchored pattern against the remainder of the string
    if (anchoredPattern.test(query.slice(i))) {
      return i;
    }
  }

  return -1;
}

/**
 * Insert a WHERE/AND condition BEFORE any top-level ORDER BY / GROUP BY /
 * HAVING / LIMIT clauses.  Keywords inside parenthesized subqueries,
 * single-quoted string literals, double-quoted SQL identifiers, line comments
 * (`-- …`), and block comments
 * ({@literal /* … * /}) are correctly ignored so that a query like
 *
 *   SELECT * FROM (SELECT * FROM t ORDER BY id LIMIT 100) sub
 *
 * receives the WHERE clause on the *outer* query rather than inside the
 * subquery.
 */
export function appendWhereCondition(query: string, condition: string): string {
  const clausePattern = /^(ORDER\s+BY|GROUP\s+BY|HAVING|LIMIT)\b/i;
  const wherePattern = /^WHERE\b/i;

  const firstClausePos = findTopLevelKeyword(query, clausePattern);

  if (firstClausePos === -1) {
    // If the query ends with a line comment (-- …), appending directly would
    // place the new clause inside the comment where the SQL engine ignores it.
    // Insert a newline separator in that case so the clause starts on its own line.
    const trimmed = query.trimEnd();
    const endsWithLineComment = /--[^\n]*$/.test(trimmed);
    const separator = endsWithLineComment ? "\n" : " ";

    if (findTopLevelKeyword(trimmed, wherePattern) !== -1) {
      return `${trimmed}${separator}AND ${condition}`;
    }
    return `${trimmed}${separator}WHERE ${condition}`;
  }

  const rawBefore = query.slice(0, firstClausePos);
  const afterClause = query.slice(firstClausePos);

  // Trim trailing whitespace, but if the trimmed text ends with a line
  // comment (-- …) we must keep the newline so the inserted clause doesn't
  // land inside the comment.
  const beforeClause = rawBefore.trimEnd();
  const endsWithLineComment = /--[^\n]*$/.test(beforeClause);
  const separator = endsWithLineComment ? "\n" : " ";

  if (findTopLevelKeyword(beforeClause, wherePattern) !== -1) {
    return `${beforeClause}${separator}AND ${condition} ${afterClause}`;
  }
  return `${beforeClause}${separator}WHERE ${condition} ${afterClause}`;
}

/**
 * How a dialect reads a quoted string. PostgreSQL (and the other engines
 * that follow the SQL standard) does not treat a backslash as an escape:
 * `'a\'` is a complete string. MySQL, BigQuery and ClickHouse do: there
 * `'a\'` is still open. A scanner that guesses wrong sees statement
 * boundaries the engine does not, or misses ones it does.
 */
interface QuoteRules {
  /** A backslash escapes the next character in '...' and "...". */
  backslashEscapes: boolean;
  /** PostgreSQL extras: E'...' escape strings and $tag$...$tag$ quoting. */
  postgres: boolean;
}

const POSTGRES_RULES: QuoteRules = { backslashEscapes: false, postgres: true };
const STANDARD_RULES: QuoteRules = { backslashEscapes: false, postgres: false };
const BACKSLASH_RULES: QuoteRules = { backslashEscapes: true, postgres: false };

/**
 * The quote rules to scan with for a database type or SQL dialect. An
 * unknown dialect is scanned under every rule set, and the caller keeps the
 * worst answer: a query is one statement only when every reading agrees.
 */
function quoteRulesFor(dialect?: string | null): QuoteRules[] {
  switch (dialect) {
    case "postgresql":
    case "cloudsql-postgres":
      return [POSTGRES_RULES];
    case "sqlite":
    case "cloudflare-d1":
    case "mssql":
    case "trino":
    case "duckdb":
    case "duckdb-iceberg":
      return [STANDARD_RULES];
    case "mysql":
    case "bigquery":
    case "clickhouse":
      return [BACKSLASH_RULES];
    // Redshift keeps the pre-9.1 PostgreSQL reading (backslash escapes) and
    // PostgreSQL's dollar quoting: read it both ways, like an unknown dialect.
    default:
      return [POSTGRES_RULES, BACKSLASH_RULES];
  }
}

function findSemicolonsWith(query: string, rules: QuoteRules): number[] {
  const indices: number[] = [];
  const len = query.length;

  for (let i = 0; i < len; i++) {
    const ch = query[i];

    if (ch === "'" || ch === '"') {
      // PostgreSQL E'...' strings do take backslash escapes.
      const escapeString =
        rules.postgres &&
        ch === "'" &&
        i > 0 &&
        /[eE]/.test(query[i - 1]) &&
        (i === 1 || !/[\w$]/.test(query[i - 2]));
      const backslash = rules.backslashEscapes || escapeString;
      for (i += 1; i < len; i++) {
        if (backslash && query[i] === "\\") {
          i++;
          continue;
        }
        if (query[i] !== ch) continue;
        if (query[i + 1] === ch) {
          i++; // doubled quote: a literal quote
          continue;
        }
        break;
      }
      continue;
    }

    if (rules.postgres && ch === "$" && (i === 0 || !/\w/.test(query[i - 1]))) {
      const tag = query
        .slice(i)
        .match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (tag) {
        const close = query.indexOf(tag, i + tag.length);
        if (close === -1) break;
        i = close + tag.length - 1;
        continue;
      }
    }

    if (ch === "-" && i + 1 < len && query[i + 1] === "-") {
      const nl = query.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }

    if (ch === "/" && i + 1 < len && query[i + 1] === "*") {
      if (i + 2 < len && query[i + 2] === "!") {
        i += 2;
        continue;
      }
      const close = query.indexOf("*/", i + 2);
      if (close === -1) break;
      i = close + 1;
      continue;
    }

    if (ch === ";") {
      indices.push(i);
    }
  }

  return indices;
}

function countSemicolonsWith(
  query: string,
  rules: QuoteRules,
): { count: number; lastIndex: number } {
  const indices = findSemicolonsWith(query, rules);
  return {
    count: indices.length,
    lastIndex: indices.length > 0 ? indices[indices.length - 1] : -1,
  };
}

/**
 * Count semicolons that are NOT inside single-quoted strings, double-quoted
 * identifiers, dollar-quoted strings (PostgreSQL), line comments (`-- …`),
 * or block comments.  Returns the total count and the character index of the
 * last top-level semicolon (or -1).
 *
 * `dialect` is a database type or SQL dialect ("postgresql", "bigquery", …).
 * Without one the query is read under every dialect's quote rules and the
 * reading with the most statement boundaries wins.
 */
export function countTopLevelSemicolons(
  query: string,
  dialect?: string | null,
): {
  count: number;
  lastIndex: number;
} {
  const end = query.trimEnd().length - 1;
  const readings = quoteRulesFor(dialect).map(rules =>
    countSemicolonsWith(query, rules),
  );
  return (
    readings.find(r => r.count > 1) ??
    readings.find(r => r.count === 1 && r.lastIndex !== end) ??
    readings[0]
  );
}

/**
 * Split a SQL string on top-level semicolons (using the same dialect-aware
 * scanner as `countTopLevelSemicolons`) and return non-empty trimmed statements.
 */
export function splitTopLevelSqlStatements(
  query: string,
  dialect?: string | null,
): string[] {
  const readings = quoteRulesFor(dialect).map(rules =>
    findSemicolonsWith(query, rules),
  );
  const indices =
    readings.reduce(
      (best, cur) => (cur.length > best.length ? cur : best),
      readings[0],
    ) ?? [];
  const statements: string[] = [];
  let start = 0;
  for (const idx of indices) {
    const part = query.slice(start, idx).trim();
    if (part) statements.push(part);
    start = idx + 1;
  }
  const tail = query.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Safely append a SQL clause (e.g. `ORDER BY id`, `LIMIT 100`) to a query
 * string.  If the query ends with a line comment (`-- …`), a newline is
 * inserted so the appended clause does not land inside the comment.
 */
export function appendSqlClause(query: string, clause: string): string {
  const trimmed = query.trimEnd();
  const endsWithLineComment = /--[^\n]*$/.test(trimmed);
  const separator = endsWithLineComment ? "\n" : " ";
  return `${trimmed}${separator}${clause}`;
}
