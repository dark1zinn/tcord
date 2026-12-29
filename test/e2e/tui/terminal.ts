/**
 * A terminal without a window: it understands what programs write and keeps the text of every cell.
 * It ignores colours, except those of picture placeholders. For pictures it can play a terminal with
 * kitty graphics. Copied from `wv`.
 */

interface Cursor {
  x: number;
  y: number;
}

/** A grid of cells. A wide character's second cell holds "" so columns stay aligned with the terminal's. */
export class Terminal {
  cols: number;
  rows: number;
  #main: string[][];
  #alt: string[][];
  #grid: string[][];
  #cursor: Cursor = { x: 0, y: 0 };
  #saved: Cursor = { x: 0, y: 0 };
  #top = 0;
  #bottom: number;
  #decoder = new TextDecoder();
  /** Unfinished escape sequence carried over to the next chunk. */
  #pending = "";
  /** Write a reply to the program (DA1, OSC 11); set by the harness. */
  reply: (s: string) => void = () => {};
  /** OSC 11 answer (`#rrggbb`), or null to leave the query unanswered like a terminal without support. */
  background: string | null = null;
  altScreen = false;
  /** Answer kitty graphics queries (`a=q`) with OK, like a terminal with the protocol. */
  kitty = false;
  /** Cell size in px for `CSI 16 t`, or null to leave it unanswered. */
  cell: { width: number; height: number } | null = null;
  /** Every kitty graphics command received (APC `G`), in order. */
  readonly graphics: { keys: Record<string, string>; payload: string }[] = [];
  /** Foreground (`#rrggbb`) a kitty placeholder (U+10EEEE) was printed with, by `x,y`. */
  readonly #placeholderFg = new Map<string, string | null>();
  /** Current SGR foreground (truecolor only), null when default. */
  #fg: string | null = null;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.#bottom = rows - 1;
    this.#main = this.#blank();
    this.#alt = this.#blank();
    this.#grid = this.#main;
  }

  #blank(): string[][] {
    return Array.from({ length: this.rows }, () => Array<string>(this.cols).fill(" "));
  }

  resize(cols: number, rows: number) {
    const fit = (g: string[][]) =>
      Array.from({ length: rows }, (_, y) =>
        Array.from({ length: cols }, (_, x) => g[y]?.[x] ?? " "),
      );
    this.cols = cols;
    this.rows = rows;
    this.#main = fit(this.#main);
    this.#alt = fit(this.#alt);
    this.#grid = this.altScreen ? this.#alt : this.#main;
    this.#top = 0;
    this.#bottom = rows - 1;
    this.#clamp();
  }

  /** The foreground colour of the placeholder last printed at (x, y). */
  placeholderFg(x: number, y: number): string | null {
    return this.#placeholderFg.get(`${x},${y}`) ?? null;
  }

  /** The character in cell (x, y): "" for the second half of a wide character. */
  at(x: number, y: number): string {
    return this.#grid[y]?.[x] ?? " ";
  }

  /** Text of each row, right-trimmed. */
  lines(): string[] {
    return this.#grid.map((r) => r.join("").trimEnd());
  }

  /** Normalized text grid: rows right-trimmed, trailing blank rows dropped. */
  text(): string {
    const l = this.lines();
    while (l.length && !l.at(-1)) l.pop();
    return l.join("\n");
  }

  feed(bytes: Uint8Array) {
    const s = this.#pending + this.#decoder.decode(bytes, { stream: true });
    this.#pending = "";
    let i = 0;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "\x1b") {
        const used = this.#escape(s, i);
        if (used === 0) {
          this.#pending = s.slice(i);
          return;
        }
        i += used;
        continue;
      }
      const cp = s.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      i += ch.length;
      if (cp < 0x20 || cp === 0x7f) this.#control(c);
      else this.#print(ch);
    }
  }

  #control(c: string) {
    if (c === "\r") this.#cursor.x = 0;
    else if (c === "\n" || c === "\v" || c === "\f") this.#lineFeed();
    else if (c === "\b") this.#cursor.x = Math.max(0, this.#cursor.x - 1);
    else if (c === "\t")
      this.#cursor.x = Math.min(this.cols - 1, (Math.floor(this.#cursor.x / 8) + 1) * 8);
  }

  #print(ch: string) {
    const w = Bun.stringWidth(ch);
    if (w === 0) {
      // Combining mark or variation selector: joins the previous cell.
      const x = Math.max(0, this.#cursor.x - 1);
      const row = this.#grid[this.#cursor.y]!;
      row[x] = (row[x] ?? "") + ch;
      return;
    }
    if (this.#cursor.x + w > this.cols) {
      this.#cursor.x = 0;
      this.#lineFeed();
    }
    const row = this.#grid[this.#cursor.y]!;
    row[this.#cursor.x] = ch;
    if (ch === "\u{10eeee}")
      this.#placeholderFg.set(`${this.#cursor.x},${this.#cursor.y}`, this.#fg);
    if (w === 2 && this.#cursor.x + 1 < this.cols) row[this.#cursor.x + 1] = "";
    // Like a terminal's pending wrap: the cursor rests on the last column until the next character.
    this.#cursor.x = Math.min(this.cols, this.#cursor.x + w);
  }

  #lineFeed() {
    if (this.#cursor.y === this.#bottom) this.#scrollUp(1);
    else this.#cursor.y = Math.min(this.rows - 1, this.#cursor.y + 1);
  }

  #scrollUp(n: number) {
    for (let k = 0; k < n; k++) {
      this.#grid.splice(this.#top, 1);
      this.#grid.splice(this.#bottom, 0, Array<string>(this.cols).fill(" "));
    }
  }

  #scrollDown(n: number) {
    for (let k = 0; k < n; k++) {
      this.#grid.splice(this.#bottom, 1);
      this.#grid.splice(this.#top, 0, Array<string>(this.cols).fill(" "));
    }
  }

  #clamp() {
    this.#cursor.x = Math.max(0, Math.min(this.cols - 1, this.#cursor.x));
    this.#cursor.y = Math.max(0, Math.min(this.rows - 1, this.#cursor.y));
  }

  #erase(y: number, from: number, to: number) {
    const row = this.#grid[y];
    if (row) for (let x = Math.max(0, from); x < Math.min(this.cols, to); x++) row[x] = " ";
  }

  /** Handle the escape sequence at `s[i]`; returns its length, or 0 when it is incomplete. */
  #escape(s: string, i: number): number {
    const kind = s[i + 1];
    if (kind === undefined) return 0;
    if (kind === "[") {
      // CSI: parameter bytes 0x30–0x3f, intermediates 0x20–0x2f, final 0x40–0x7e.
      let j = i + 2;
      while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
      if (j >= s.length) return 0;
      this.#csi(s.slice(i + 2, j), s[j]!);
      return j - i + 1;
    }
    if (kind === "]" || kind === "P" || kind === "_" || kind === "^" || kind === "X") {
      // OSC / DCS / APC / PM / SOS: up to BEL (OSC only) or ST.
      let j = i + 2;
      while (j < s.length) {
        if (kind === "]" && s[j] === "\x07") break;
        if (s[j] === "\x1b" && s[j + 1] === "\\") break;
        j++;
      }
      if (j >= s.length) return 0;
      const body = s.slice(i + 2, j);
      if (kind === "_" && body.startsWith("G")) this.#graphics(body.slice(1));
      if (kind === "]" && body === "11;?" && this.background) {
        const hex = this.background.slice(1);
        const ch = (k: number) => hex.slice(k, k + 2).repeat(2);
        this.reply(`\x1b]11;rgb:${ch(0)}/${ch(2)}/${ch(4)}\x1b\\`);
      }
      return j - i + (s[j] === "\x07" ? 1 : 2);
    }
    if (kind === "(" || kind === ")" || kind === "*" || kind === "+" || kind === "#") {
      return s.length > i + 2 ? 3 : 0; // Charset designation / DEC line attributes.
    }
    if (kind === "7") this.#saved = { ...this.#cursor };
    else if (kind === "8") this.#cursor = { ...this.#saved };
    else if (kind === "D") this.#lineFeed();
    else if (kind === "E") {
      this.#cursor.x = 0;
      this.#lineFeed();
    } else if (kind === "M") {
      if (this.#cursor.y === this.#top) this.#scrollDown(1);
      else this.#cursor.y = Math.max(0, this.#cursor.y - 1);
    } else if (kind === "c") {
      this.#main = this.#blank();
      this.#alt = this.#blank();
      this.#grid = this.#main;
      this.altScreen = false;
      this.#cursor = { x: 0, y: 0 };
    }
    return 2;
  }

  #csi(params: string, final: string) {
    const priv = params[0] === "?" || params[0] === ">" || params[0] === "<" || params[0] === "=";
    const nums = (priv ? params.slice(1) : params).split(";").map((p) => Number.parseInt(p, 10));
    const n = (k: number, def: number) =>
      Number.isFinite(nums[k]) && nums[k]! > 0 ? nums[k]! : def;
    const c = this.#cursor;
    if (priv) {
      if (params[0] === "?" && (final === "h" || final === "l")) {
        for (const mode of nums)
          if (mode === 1049 || mode === 1047 || mode === 47) this.#switchScreen(final === "h");
      }
      // Device attributes: answer like a VT220 so programs stop waiting for capabilities.
      if (params[0] === ">" && final === "c") this.reply("\x1b[>1;10;0c");
      return;
    }
    switch (final) {
      case "c":
        this.reply("\x1b[?62;22c");
        return;
      case "t":
        if (nums[0] === 16 && this.cell)
          this.reply(`\x1b[6;${this.cell.height};${this.cell.width}t`);
        return;
      case "m":
        this.#sgr(params);
        return;
      case "n":
        if (nums[0] === 6) this.reply(`\x1b[${c.y + 1};${c.x + 1}R`);
        return;
      case "H":
      case "f":
        c.y = n(0, 1) - 1;
        c.x = n(1, 1) - 1;
        break;
      case "A":
        c.y -= n(0, 1);
        break;
      case "B":
      case "e":
        c.y += n(0, 1);
        break;
      case "C":
      case "a":
        c.x += n(0, 1);
        break;
      case "D":
        c.x -= n(0, 1);
        break;
      case "E":
        c.y += n(0, 1);
        c.x = 0;
        break;
      case "F":
        c.y -= n(0, 1);
        c.x = 0;
        break;
      case "G":
      case "`":
        c.x = n(0, 1) - 1;
        break;
      case "d":
        c.y = n(0, 1) - 1;
        break;
      case "J": {
        const mode = nums[0] || 0;
        if (mode === 0) {
          this.#erase(c.y, c.x, this.cols);
          for (let y = c.y + 1; y < this.rows; y++) this.#erase(y, 0, this.cols);
        } else if (mode === 1) {
          for (let y = 0; y < c.y; y++) this.#erase(y, 0, this.cols);
          this.#erase(c.y, 0, c.x + 1);
        } else for (let y = 0; y < this.rows; y++) this.#erase(y, 0, this.cols);
        return;
      }
      case "K": {
        const mode = nums[0] || 0;
        if (mode === 0) this.#erase(c.y, c.x, this.cols);
        else if (mode === 1) this.#erase(c.y, 0, c.x + 1);
        else this.#erase(c.y, 0, this.cols);
        return;
      }
      case "X":
        this.#erase(c.y, c.x, c.x + n(0, 1));
        return;
      case "@": {
        const row = this.#grid[c.y]!;
        row.splice(c.x, 0, ...Array<string>(n(0, 1)).fill(" "));
        row.length = this.cols;
        return;
      }
      case "P": {
        const row = this.#grid[c.y]!;
        row.splice(c.x, n(0, 1));
        while (row.length < this.cols) row.push(" ");
        return;
      }
      case "S":
        this.#scrollUp(n(0, 1));
        return;
      case "T":
        this.#scrollDown(n(0, 1));
        return;
      case "L":
      case "M": {
        const [top, bottom] = [this.#top, this.#bottom];
        this.#top = c.y;
        if (final === "L") this.#scrollDown(n(0, 1));
        else this.#scrollUp(n(0, 1));
        [this.#top, this.#bottom] = [top, bottom];
        return;
      }
      case "r":
        this.#top = n(0, 1) - 1;
        this.#bottom = n(1, this.rows) - 1;
        c.x = 0;
        c.y = 0;
        return;
      case "s":
        this.#saved = { ...c };
        return;
      case "u":
        this.#cursor = { ...this.#saved };
        return;
      default:
        return; // SGR (m) and everything else: no effect on the text grid.
    }
    this.#clamp();
  }

  #graphics(body: string) {
    const at = body.indexOf(";");
    const head = at < 0 ? body : body.slice(0, at);
    const keys = Object.fromEntries(head.split(",").map((kv) => kv.split("=") as [string, string]));
    this.graphics.push({ keys, payload: at < 0 ? "" : body.slice(at + 1) });
    if (this.kitty && keys.a === "q") this.reply(`\x1b_Gi=${keys.i};OK\x1b\\`);
  }

  /** Track the truecolor foreground; other attributes don't matter here. */
  #sgr(params: string) {
    const p = params.split(/[;:]/).map((v) => (v === "" ? 0 : Number(v)));
    for (let i = 0; i < p.length; i++) {
      const v = p[i]!;
      if (v === 0 || v === 39) this.#fg = null;
      else if (v === 38 || v === 48) {
        const mode = p[i + 1];
        if (mode === 2) {
          if (v === 38)
            this.#fg = `#${p
              .slice(i + 2, i + 5)
              .map((n) => n.toString(16).padStart(2, "0"))
              .join("")}`;
          i += 4;
        } else if (mode === 5) i += 2;
      }
    }
  }

  #switchScreen(alt: boolean) {
    if (alt === this.altScreen) return;
    this.altScreen = alt;
    if (alt) {
      this.#saved = { ...this.#cursor };
      this.#alt = this.#blank();
      this.#grid = this.#alt;
    } else {
      this.#grid = this.#main;
      this.#cursor = { ...this.#saved };
    }
  }
}
