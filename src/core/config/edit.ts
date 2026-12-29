/**
 * In-place TOML editing: set one dotted key and change nothing else. Comments, blank lines, key order and formatting
 * elsewhere stay byte-identical.
 *
 * This is a span scanner, not a full TOML parser: the source is validated with `Bun.TOML.parse` first, then scanned
 * just far enough to know where each key's value starts and ends and where each table's last entry is.
 */

export type TomlValue = string | number | boolean | TomlValue[];

interface Container {
  kind: "root" | "table" | "array-table" | "inline";
  path: string[];
  /** root/table: end of the last entry's line (or of the header line). inline: end of the last value. */
  insertAt: number;
  /** Leading whitespace of the last entry, reused for inserted lines. */
  indent: string;
  /** Inline tables: index of `{` and `}`; `empty` when they hold no entries. */
  open: number;
  close: number;
  empty: boolean;
}

interface Entry {
  /** Full path: the container's path plus the (possibly dotted) key. */
  path: string[];
  container: Container;
  valueStart: number;
  valueEnd: number;
  /** The value is an inline table. */
  inline: boolean;
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

class Scanner {
  i = 0;
  readonly root: Container = {
    kind: "root",
    path: [],
    insertAt: 0,
    indent: "",
    open: -1,
    close: -1,
    empty: true,
  };
  readonly containers: Container[] = [this.root];
  readonly entries: Entry[] = [];

  constructor(readonly s: string) {}

  scan(): void {
    const { s } = this;
    let cur = this.root;
    while (this.i < s.length) {
      this.skipWs();
      const c = s[this.i];
      if (c === undefined) break;
      if (c === "\n" || c === "\r") {
        this.i++;
        continue;
      }
      if (c === "#") {
        this.skipComment();
        continue;
      }
      if (c === "[") {
        const arrayTable = s[this.i + 1] === "[";
        this.i += arrayTable ? 2 : 1;
        const path = this.key();
        this.skipWs();
        this.expect(arrayTable ? "]]" : "]");
        const end = this.endOfLine();
        cur = {
          kind: arrayTable ? "array-table" : "table",
          path,
          insertAt: end,
          indent: "",
          open: -1,
          close: -1,
          empty: true,
        };
        this.containers.push(cur);
        continue;
      }
      const indent = s.slice(s.lastIndexOf("\n", this.i - 1) + 1, this.i);
      this.keyValue(cur, false);
      cur.insertAt = this.endOfLine();
      cur.indent = indent;
      cur.empty = false;
    }
  }

  /** `key = value` inside `owner`; records the entry unless inside an array. */
  private keyValue(owner: Container, nested: boolean): void {
    const rel = this.key();
    this.skipWs();
    this.expect("=");
    this.skipWs();
    const path = [...owner.path, ...rel];
    const start = this.i;
    const inline = this.s[start] === "{";
    this.value(path, nested, true);
    this.entries.push({
      path,
      container: owner,
      valueStart: start,
      valueEnd: this.valueEnd(start),
      inline,
    });
  }

  /** Where the value scanned from `start` ends (scalars stop before trailing blanks). */
  private valueEnd(start: number): number {
    let end = this.i;
    while (end > start && (this.s[end - 1] === " " || this.s[end - 1] === "\t")) end--;
    return end;
  }

  /** Scan one value. `record`: register inline tables as containers (not inside arrays). */
  private value(path: string[], nested: boolean, record: boolean): void {
    const { s } = this;
    if (s.startsWith('"""', this.i)) return this.multiline('"""', true);
    if (s.startsWith("'''", this.i)) return this.multiline("'''", false);
    const c = s[this.i];
    if (c === '"' || c === "'") {
      this.quoted();
      return;
    }
    if (c === "[") {
      this.i++;
      for (;;) {
        this.skipBlank();
        if (s[this.i] === "]") break;
        this.value(path, true, false);
        this.skipBlank();
        if (s[this.i] === ",") this.i++;
        else if (s[this.i] !== "]") throw this.error("expected , or ] in array");
      }
      this.i++;
      return;
    }
    if (c === "{") {
      const table: Container = {
        kind: "inline",
        path,
        insertAt: this.i + 1,
        indent: "",
        open: this.i,
        close: -1,
        empty: true,
      };
      this.i++;
      for (;;) {
        this.skipBlank();
        if (s[this.i] === "}") break;
        if (record) {
          this.keyValue(table, true);
          table.insertAt = this.entries.at(-1)?.valueEnd ?? table.insertAt;
        } else {
          this.key();
          this.skipWs();
          this.expect("=");
          this.skipWs();
          this.value(path, true, false);
        }
        table.empty = false;
        this.skipBlank();
        if (s[this.i] === ",") this.i++;
        else if (s[this.i] !== "}") throw this.error("expected , or } in inline table");
      }
      table.close = this.i;
      this.i++;
      if (record) this.containers.push(table);
      return;
    }
    // Number, boolean or date-time (which may contain a space): runs to a delimiter.
    const stop = nested ? /[#\r\n,\]}]/ : /[#\r\n]/;
    while (this.i < s.length && !stop.test(s[this.i] as string)) this.i++;
  }

  private multiline(quote: string, escapes: boolean): void {
    const { s } = this;
    this.i += 3;
    for (;;) {
      if (this.i >= s.length) throw this.error("unterminated multi-line string");
      if (escapes && s[this.i] === "\\") this.i += 2;
      else if (s.startsWith(quote, this.i)) {
        this.i += 3;
        // Up to two quotes right before the delimiter belong to the content.
        for (let extra = 0; extra < 2 && s[this.i] === quote[0]; extra++) this.i++;
        return;
      } else this.i++;
    }
  }

  /** A single-line basic or literal string; returns its decoded text. */
  private quoted(): string {
    const { s } = this;
    const q = s[this.i];
    const start = ++this.i;
    for (;;) {
      const c = s[this.i];
      if (c === undefined || c === "\n") throw this.error("unterminated string");
      if (c === q) break;
      this.i += q === '"' && c === "\\" ? 2 : 1;
    }
    const raw = s.slice(start, this.i++);
    return q === '"' ? unescapeBasic(raw) : raw;
  }

  /** A (possibly dotted, possibly quoted) key. */
  private key(): string[] {
    const { s } = this;
    const parts: string[] = [];
    for (;;) {
      this.skipWs();
      const c = s[this.i];
      if (c === '"' || c === "'") parts.push(this.quoted());
      else {
        const start = this.i;
        while (this.i < s.length && /[A-Za-z0-9_-]/.test(s[this.i] as string)) this.i++;
        if (this.i === start) throw this.error("expected a key");
        parts.push(s.slice(start, this.i));
      }
      this.skipWs();
      if (s[this.i] !== ".") return parts;
      this.i++;
    }
  }

  private expect(token: string): void {
    if (!this.s.startsWith(token, this.i)) throw this.error(`expected ${token}`);
    this.i += token.length;
  }

  /** Skip trailing blanks and a comment, consume the newline; returns the index after it. */
  private endOfLine(): number {
    this.skipWs();
    if (this.s[this.i] === "#") this.skipComment();
    if (this.s.startsWith("\r\n", this.i)) this.i += 2;
    else if (this.s[this.i] === "\n") this.i++;
    else if (this.i < this.s.length) throw this.error("expected end of line");
    return this.i;
  }

  private skipWs(): void {
    while (this.s[this.i] === " " || this.s[this.i] === "\t") this.i++;
  }

  private skipComment(): void {
    while (this.i < this.s.length && this.s[this.i] !== "\n" && this.s[this.i] !== "\r") this.i++;
  }

  /** Whitespace, newlines and comments (allowed between array items). */
  private skipBlank(): void {
    for (;;) {
      const c = this.s[this.i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i++;
      else if (c === "#") this.skipComment();
      else return;
    }
  }

  private error(message: string): Error {
    const line = this.s.slice(0, this.i).split("\n").length;
    return new Error(`can't edit TOML: ${message} at line ${line}`);
  }
}

function unescapeBasic(raw: string): string {
  const simple: Record<string, string> = {
    b: "\b",
    t: "\t",
    n: "\n",
    f: "\f",
    r: "\r",
    e: "\x1b",
    '"': '"',
    "\\": "\\",
  };
  return raw.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (_, e: string) =>
    e.length > 1 ? String.fromCodePoint(Number.parseInt(e.slice(1), 16)) : (simple[e] ?? e),
  );
}

/** A TOML basic string literal for `s`. */
function formatString(s: string): string {
  const simple: Record<string, string> = {
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
    '"': '\\"',
    "\\": "\\\\",
  };
  let body = "";
  for (const c of s) {
    const code = c.charCodeAt(0);
    body +=
      simple[c] ?? (code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : c);
  }
  return `"${body}"`;
}

/** Format a value as TOML source. */
export function formatTomlValue(value: TomlValue): string {
  if (typeof value === "string") return formatString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(", ")}]`;
  throw new Error(`can't write ${typeof value} values to TOML`);
}

function formatKey(path: string[]): string {
  return path.map((p) => (BARE_KEY.test(p) ? p : formatString(p))).join(".");
}

const startsWith = (path: string[], prefix: string[]) =>
  prefix.length <= path.length && prefix.every((p, i) => path[i] === p);
const same = (a: string[], b: string[]) => a.length === b.length && startsWith(a, b);

/**
 * Return `source` with the dotted `key` set to `value`, changing only what's needed: an existing value is replaced
 * in place (an inline comment after it is kept; a multi-line array or inline table is replaced as a whole), a new
 * key goes after the last entry of its table (or into its inline table), and a missing table gets a `[header]` at
 * the end of the file after a blank line. Throws for invalid TOML and shapes it can't edit safely (arrays of
 * tables, keys below a non-table value, setting a table to a value).
 */
export function setTomlValue(source: string, key: string, value: TomlValue): string {
  const path = key.split(".");
  if (path.some((p) => p === "")) throw new Error(`invalid key: ${key}`);
  try {
    Bun.TOML.parse(source);
  } catch (e) {
    throw new Error(`can't edit invalid TOML: ${(e as Error).message}`, { cause: e });
  }
  const scanner = new Scanner(source);
  scanner.scan();
  const { entries, containers } = scanner;
  const text = formatTomlValue(value);
  const splice = (at: number, end: number, insert: string) =>
    source.slice(0, at) + insert + source.slice(end);

  for (const c of containers) {
    if (c.kind === "array-table" && startsWith(path, c.path))
      throw new Error(`can't set ${key}: [[${formatKey(c.path)}]] is an array of tables`);
  }
  const existing = entries.find((e) => same(e.path, path));
  if (existing) return splice(existing.valueStart, existing.valueEnd, text);
  if (
    containers.some((c) => c.kind !== "root" && startsWith(c.path, path)) ||
    entries.some((e) => startsWith(e.path, path))
  )
    throw new Error(`can't set ${key}: it is a table`);
  const blocker = entries.find((e) => !e.inline && startsWith(path, e.path));
  if (blocker) throw new Error(`can't set ${key}: ${formatKey(blocker.path)} is not a table`);

  const parent = path.slice(0, -1);
  let best = scanner.root;
  for (const c of containers)
    if (startsWith(parent, c.path) && c.path.length > best.path.length) best = c;
  const nl = source.includes("\r\n") ? "\r\n" : "\n";

  if (best.kind === "inline") {
    const assignment = `${formatKey(path.slice(best.path.length))} = ${text}`;
    if (best.empty) return splice(best.open + 1, best.close, ` ${assignment} `);
    return splice(best.insertAt, best.insertAt, `, ${assignment}`);
  }
  // Below its container the parent table may already exist through dotted keys (`eq.preset = …` in
  // [playback]); then it can't get a header of its own, so the key joins them as another dotted key.
  const next = parent[best.path.length];
  const dotted =
    same(best.path, parent) ||
    entries.some(
      (e) => e.container === best && next !== undefined && e.path[best.path.length] === next,
    );
  if (dotted) {
    const at = best.insertAt;
    const lead = at === source.length && at > 0 && !source.endsWith("\n") ? nl : "";
    const assignment = `${formatKey(path.slice(best.path.length))} = ${text}`;
    return splice(at, at, `${lead}${best.indent}${assignment}${nl}`);
  }
  let out = source;
  if (out.length > 0) {
    if (!out.endsWith("\n")) out += nl;
    if (!out.endsWith(nl + nl)) out += nl;
  }
  return `${out}[${formatKey(parent)}]${nl}${formatKey(path.slice(-1))} = ${text}${nl}`;
}
