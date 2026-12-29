/** Everything before the chat: the account risk, logging in, connecting, and what failed. */
import { ErrorCorrectionLevel, QRCode } from "@opentui/qrcode";
import { version } from "../../../package.json";
import { t } from "../../core/i18n.ts";
import { textFile } from "../../core/files.ts";
import { truncate, width, wrapWords } from "../../core/text.ts";
import type { MfaMethod } from "../../engine/generated/MfaMethod.ts";
import { RISK } from "../../core/risk.ts";
import { describeFailure } from "../../session/errors.ts";
import type { Canvas, Rect } from "../canvas.ts";
import { TextInput } from "../input.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";

type Field = "login" | "password" | "remember" | "submit" | "method" | "code" | "sms";

const CARD_WIDTH = 60;

const methodName = (method: MfaMethod): string =>
  ({ totp: t("Authenticator app"), sms: t("SMS"), backup: t("Backup code") })[method];

/** The dark squares of a code, with the light border that cameras need. */
function qrModules(text: string): boolean[][] {
  const code = QRCode.encodeText(text, ErrorCorrectionLevel.L, { boostEcl: false });
  const border = 2;
  return Array.from({ length: code.size + 2 * border }, (_, y) =>
    Array.from({ length: code.size + 2 * border }, (_unused, x) => {
      const [column, row] = [x - border, y - border];
      const isInside = column >= 0 && row >= 0 && column < code.size && row < code.size;
      return isInside && code.getModule(column, row);
    }),
  );
}

export class Login implements Layer {
  readonly #host: Host;
  readonly #login = new TextInput();
  readonly #password = new TextInput({ secret: true });
  readonly #code = new TextInput({ secret: true });
  #tab: "password" | "qr" = "password";
  #focus: Field = "login";
  #method: MfaMethod | null = null;
  /** The phone number a code was sent to. */
  #sentTo: string | null = null;
  /** A request is running. */
  #busy = false;
  /** Something is missing in the form. */
  #missing: string | null = null;
  /** Whether the user knows the risk; null until that was looked up. */
  #knowsRisk: boolean | null = null;
  #qr: { url: string; modules: boolean[][] } | null = null;
  /** The login state in which a new code was asked for. */
  #renewed = -1;

  constructor(host: Host) {
    this.#host = host;
    textFile(host.paths.riskSeen)
      .read()
      .then((text) => (this.#knowsRisk = text !== null))
      .catch(() => (this.#knowsRisk = false))
      .finally(host.redraw);
  }

  get #connection() {
    return this.#host.session.connection;
  }

  get #needsCode(): boolean {
    return this.#connection.auth.kind === "waitingForMfa";
  }

  get #fields(): Field[] {
    if (this.#tab === "qr") return [];
    if (!this.#needsCode) return ["login", "password", "remember", "submit"];
    const sms: Field[] = this.#chosenMethod === "sms" ? ["sms"] : [];
    const methods: Field[] = this.#methods.length > 1 ? ["method"] : [];
    return [...methods, ...sms, "code", "submit"];
  }

  /** The field with the keyboard, also right after the form changed. */
  get #field(): Field | undefined {
    const fields = this.#fields;
    if (fields.includes(this.#focus)) return this.#focus;
    return this.#needsCode ? "code" : fields[0];
  }

  get #methods(): MfaMethod[] {
    const { mfaMethods } = this.#connection.auth;
    return mfaMethods.length > 0 ? mfaMethods : ["totp"];
  }

  get #chosenMethod(): MfaMethod {
    const methods = this.#methods;
    return methods.find((method) => method === this.#method) ?? methods[0] ?? "totp";
  }

  get #showsRisk(): boolean {
    return this.#connection.stage.kind === "signedOut" && this.#knowsRisk === false;
  }

  // ----- keys --------------------------------------------------------------------------------

  key(key: Key): void {
    const { stage } = this.#connection;
    if (this.#showsRisk) {
      if (key === "enter") this.#acceptRisk();
      return;
    }
    switch (stage.kind) {
      case "connecting":
        if (key === "escape") this.#connection.giveUp();
        return;
      case "failed":
        if (key === "r" || key === "enter") void this.#connection.retry();
        else if (key === "l") void this.#host.session.connection.logout();
        return;
      case "signedOut":
        this.#formKey(key);
        return;
      default:
        return;
    }
  }

  #acceptRisk(): void {
    this.#knowsRisk = true;
    textFile(this.#host.paths.riskSeen)
      .write(`${new Date().toISOString()}\n`)
      .catch((error: unknown) => this.#host.log("risk notice", error));
  }

  #formKey(key: Key): void {
    if (key === "alt+q") return this.#switchTab();
    if (this.#tab === "qr") {
      if (key === "enter" && !this.#connection.auth.qrUrl) this.#startQr();
      return;
    }
    const field = this.#field;
    const fields = this.#fields;
    const step = (by: number): void => {
      const at = fields.findIndex((other) => other === field);
      this.#focus = fields[(at + by + fields.length) % fields.length] ?? "login";
    };
    if (key === "tab" || key === "down" || key === "f6") return step(1);
    if (key === "shift+tab" || key === "up" || key === "shift+f6") return step(-1);
    if (key === "escape" && this.#needsCode) return void this.#back();
    if (key === "enter") {
      if (field === "login" && !this.#password.text) this.#focus = "password";
      else if (field === "sms") void this.#sendSms();
      else void this.#submit();
      return;
    }
    switch (field) {
      case "login":
        this.#login.key(key);
        break;
      case "password":
        this.#password.key(key);
        break;
      case "code":
        this.#code.key(key);
        break;
      case "remember":
        if (key === "space") this.#toggleRemember();
        break;
      case "method":
        if (key === "left" || key === "right" || key === "space") {
          const methods = this.#methods;
          const at = methods.indexOf(this.#chosenMethod) + (key === "left" ? -1 : 1);
          this.#method = methods.at(at % methods.length) ?? null;
        }
        break;
      default:
        break;
    }
  }

  paste(text: string): void {
    if (this.#connection.stage.kind !== "signedOut" || this.#showsRisk) return;
    const input = { login: this.#login, password: this.#password, code: this.#code };
    const field = this.#field;
    if (field === "login" || field === "password" || field === "code") {
      input[field].insert(text.trim());
    }
  }

  #toggleRemember(): void {
    const { general } = this.#host.settings;
    void this.#host.change("general.remember_session", !general.remember_session);
  }

  #switchTab(): void {
    this.#missing = null;
    if (this.#tab === "qr") {
      this.#tab = "password";
      this.#connection.cancelQr();
    } else {
      this.#tab = "qr";
      this.#startQr();
    }
  }

  #startQr(): void {
    this.#renewed = this.#connection.auth.version;
    void this.#connection.startQr();
  }

  async #back(): Promise<void> {
    this.#code.set("");
    this.#sentTo = null;
    await this.#connection.logout();
  }

  async #run(call: () => Promise<void>): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      await call();
    } finally {
      this.#busy = false;
      this.#host.redraw();
    }
  }

  async #sendSms(): Promise<void> {
    await this.#run(async () => {
      this.#sentTo = await this.#connection.sendMfaSms();
      if (this.#sentTo !== null) this.#focus = "code";
    });
  }

  async #submit(): Promise<void> {
    this.#missing = null;
    if (this.#needsCode) {
      const code = this.#code.text.trim();
      if (!code) {
        this.#missing = t("Enter the code.");
        return;
      }
      await this.#run(() => this.#connection.submitMfa(this.#chosenMethod, code));
      // A code works once.
      this.#code.set("");
      return;
    }
    const login = this.#login.text.trim();
    if (!login || !this.#password.text) {
      this.#missing = t("Enter your email or phone number and password.");
      return;
    }
    await this.#run(() => this.#connection.loginPassword(login, this.#password.text));
    // A wrong password stays, to be corrected; a right one is not needed any more.
    if (this.#connection.auth.failure === null) this.#password.set("");
  }

  // ----- hints -------------------------------------------------------------------------------

  hints(): Hint[] {
    const { stage } = this.#connection;
    const common = this.#host.commonHints();
    if (this.#showsRisk) return [{ keys: "Enter", text: t("I understand") }, ...common];
    if (stage.kind === "connecting") return [{ keys: "Esc", text: t("cancel") }, ...common];
    if (stage.kind === "failed") {
      return [
        { keys: "r", text: t("try again") },
        { keys: "l", text: t("use another account") },
        ...common,
      ];
    }
    if (stage.kind !== "signedOut") return common;
    if (this.#tab === "qr") {
      return [{ keys: "Alt+Q", text: t("use email") }, ...common];
    }
    const field = this.#field;
    const main: Record<Field, Hint> = {
      login: { keys: "Enter", text: t("next") },
      password: { keys: "Enter", text: t("log in") },
      remember: { keys: "Space", text: t("change") },
      submit: { keys: "Enter", text: this.#needsCode ? t("verify") : t("log in") },
      method: { keys: "Left/Right", text: t("change") },
      code: { keys: "Enter", text: t("verify") },
      sms: { keys: "Enter", text: t("send the code") },
    };
    return [
      ...(field ? [main[field]] : []),
      { keys: "Tab", text: t("next field") },
      this.#needsCode
        ? { keys: "Esc", text: t("back") }
        : { keys: "Alt+Q", text: t("use a QR code") },
      ...common,
    ];
  }

  // ----- painting ----------------------------------------------------------------------------

  paint(canvas: Canvas): void {
    canvas.text(2, 0, `Tcord ${version}`, "muted");
    const { stage } = this.#connection;
    if (this.#showsRisk) return this.#paintRisk(canvas);
    switch (stage.kind) {
      case "restoring":
        return this.#paintMessage(canvas, [t("Restoring your session…")]);
      case "connecting":
        return this.#paintMessage(canvas, [t("Connecting to Discord…")]);
      case "failed": {
        const reason = stage.reason ?? t("Not connected.");
        return this.#paintMessage(canvas, [
          `${this.#host.glyphs.warning} ${reason}`,
          "",
          t("You are still logged in. Try again, or use another account."),
        ]);
      }
      case "signedOut":
        // Until the lookup is done, nothing jumps around.
        if (this.#knowsRisk === null) return;
        this.#renewQr();
        if (this.#tab === "qr") this.#paintQr(canvas);
        else this.#paintForm(canvas);
        return;
      case "online":
        return;
    }
  }

  #paintMessage(canvas: Canvas, paragraphs: string[]): void {
    const { area } = canvas;
    const max = Math.min(CARD_WIDTH, area.w - 4);
    const lines = paragraphs.flatMap((text) => wrapWords(text, max));
    const top = Math.max(1, Math.floor((area.h - lines.length) / 2));
    const left = Math.max(1, Math.floor((area.w - max) / 2));
    lines.forEach((line, index) => {
      canvas.text(left, top + index, line, index === 0 ? "text" : "muted", { bold: index === 0 });
    });
  }

  /** A centred box with a title. Returns the area inside. */
  #paintCard(canvas: Canvas, title: string, rows: number): Rect {
    const { area } = canvas;
    const w = Math.min(CARD_WIDTH, area.w);
    const h = Math.min(rows + 2, area.h - 1);
    const rect = {
      x: Math.floor((area.w - w) / 2),
      y: Math.max(1, Math.floor((area.h - h) / 2)),
      w,
      h,
    };
    canvas.fill(rect, "surface");
    canvas.box(rect, true, "accent");
    canvas.text(rect.x + 2, rect.y, ` ${truncate(title, w - 6)} `, "accent", { bold: true });
    return { x: rect.x + 3, y: rect.y + 1, w: w - 6, h: h - 2 };
  }

  #paintRisk(canvas: Canvas): void {
    const max = Math.min(CARD_WIDTH, canvas.area.w) - 6;
    const lines = wrapWords(t(RISK), max);
    const inner = this.#paintCard(canvas, t("Before you log in"), lines.length + 4);
    canvas.clip(inner, () => {
      lines.forEach((line, index) => canvas.text(inner.x, inner.y + 1 + index, line, "text"));
      this.#paintButton(canvas, inner, inner.y + inner.h - 1, t("I understand"), true, () =>
        this.#acceptRisk(),
      );
    });
  }

  /** A button at the right edge. */
  #paintButton(
    canvas: Canvas,
    inner: Rect,
    y: number,
    text: string,
    focused: boolean,
    click: () => void,
  ): void {
    const label = `[ ${text} ]`;
    const x = inner.x + inner.w - width(label);
    canvas.text(x, y, label, focused ? "accent" : "text", {
      bold: focused,
      ...(focused && { bg: "selection" }),
    });
    canvas.hit({ rect: { x, y, w: width(label), h: 1 }, click });
  }

  #paintInput(
    canvas: Canvas,
    inner: Rect,
    y: number,
    field: Field,
    label: string,
    input: TextInput,
  ): void {
    const focused = this.#field === field;
    canvas.text(inner.x, y, label, focused ? "accent" : "text", { bold: focused });
    const rect = { x: inner.x, y: y + 1, w: inner.w, h: 3 };
    canvas.box(rect, focused, focused ? "accent" : "border");
    input.paint(canvas, { x: rect.x + 2, y: rect.y + 1, w: rect.w - 4, h: 1 }, focused);
    canvas.hit({ rect: { ...rect, y, h: 4 }, click: () => (this.#focus = field) });
  }

  get #problem(): string | null {
    const { failure, retryAfter } = this.#connection.auth;
    return this.#missing ?? (failure && describeFailure(failure, retryAfter));
  }

  #paintProblem(canvas: Canvas, inner: Rect, y: number, room: number): void {
    const text = this.#busy ? t("Asking Discord…") : this.#problem;
    if (!text) return;
    const shown = this.#busy ? text : `${this.#host.glyphs.warning} ${text}`;
    wrapWords(shown, inner.w)
      .slice(0, room)
      .forEach((line, index) => {
        canvas.text(inner.x, y + index, line, this.#busy ? "muted" : "error");
      });
  }

  #paintTabs(canvas: Canvas, x: number, y: number): void {
    let at = x;
    for (const tab of ["password", "qr"] as const) {
      const active = tab === this.#tab;
      const name = tab === "qr" ? t("QR code") : t("Email");
      const label = active ? `[ ${name} ]` : `  ${name}  `;
      canvas.text(at, y, label, active ? "accent" : "muted", { bold: active });
      canvas.hit({
        rect: { x: at, y, w: width(label), h: 1 },
        click: () => void (active || this.#switchTab()),
      });
      at += width(label) + 1;
    }
  }

  #paintForm(canvas: Canvas): void {
    if (this.#needsCode) return this.#paintCode(canvas);
    const inner = this.#paintCard(canvas, t("Log in"), 15);
    canvas.clip(inner, () => {
      this.#paintTabs(canvas, inner.x, inner.y);
      const { y } = inner;
      this.#paintInput(canvas, inner, y + 2, "login", t("Email or phone number"), this.#login);
      this.#paintInput(canvas, inner, y + 6, "password", t("Password"), this.#password);
      const focused = this.#field === "remember";
      const mark = this.#host.settings.general.remember_session ? "x" : " ";
      const label = `[${mark}] ${t("Keep me logged in (saved in the system keyring)")}`;
      canvas.text(inner.x, y + 10, label, focused ? "accent" : "text", {
        bold: focused,
        ...(focused && { bg: "selection" }),
      });
      canvas.hit({
        rect: { x: inner.x, y: y + 10, w: inner.w, h: 1 },
        click: () => this.#toggleRemember(),
      });
      this.#paintProblem(canvas, inner, y + 11, 3);
      this.#paintButton(
        canvas,
        inner,
        y + 14,
        t("Log in"),
        this.#field === "submit",
        () => void this.#submit(),
      );
    });
  }

  #paintCode(canvas: Canvas): void {
    const inner = this.#paintCard(canvas, t("Two-factor authentication"), 12);
    const methods = this.#methods;
    canvas.clip(inner, () => {
      let x = inner.x;
      for (const method of methods) {
        const chosen = method === this.#chosenMethod;
        const label = chosen ? `[ ${methodName(method)} ]` : `  ${methodName(method)}  `;
        const focused = this.#field === "method" && chosen;
        canvas.text(x, inner.y, label, chosen ? "accent" : "muted", {
          bold: chosen,
          ...(focused && { bg: "selection" }),
        });
        canvas.hit({
          rect: { x, y: inner.y, w: width(label), h: 1 },
          click: () => (this.#method = method),
        });
        x += width(label) + 1;
      }
      const { y } = inner;
      if (this.#chosenMethod === "sms") {
        const focused = this.#field === "sms";
        const label = this.#sentTo
          ? t("Code sent to {phone}", { phone: this.#sentTo })
          : t("Send SMS code");
        canvas.text(inner.x, y + 2, `[ ${label} ]`, focused ? "accent" : "text", {
          bold: focused,
          ...(focused && { bg: "selection" }),
        });
        canvas.hit({
          rect: { x: inner.x, y: y + 2, w: inner.w, h: 1 },
          click: () => void this.#sendSms(),
        });
      }
      this.#paintInput(canvas, inner, y + 4, "code", t("Code"), this.#code);
      this.#paintProblem(canvas, inner, y + 8, 3);
      this.#paintButton(
        canvas,
        inner,
        y + 11,
        t("Verify"),
        this.#field === "submit",
        () => void this.#submit(),
      );
    });
  }

  /** A code that ran out is replaced without asking. */
  #renewQr(): void {
    const { kind, failure, version: state } = this.#connection.auth;
    const expired = failure === "qrExpired" && kind !== "waitingForQr";
    if (this.#tab === "qr" && expired && state !== this.#renewed) this.#startQr();
  }

  #paintQr(canvas: Canvas): void {
    const { area } = canvas;
    const { qrUrl, qrUser, qrExpiresAt, failure } = this.#connection.auth;
    this.#paintTabs(canvas, 2, 1);
    if (qrUser) {
      const text = t("Check your phone — logging in as {username}", { username: qrUser.username });
      return this.#paintMessage(canvas, [text]);
    }
    if (!qrUrl) {
      const problem = failure && failure !== "qrExpired" ? this.#problem : null;
      return this.#paintMessage(
        canvas,
        problem ? [problem, "", t("Press Enter for a new code.")] : [t("Generating QR code…")],
      );
    }
    if (this.#qr?.url !== qrUrl) this.#qr = { url: qrUrl, modules: qrModules(qrUrl) };
    const { modules } = this.#qr;
    const rows = Math.ceil(modules.length / 2);
    const left = 2;
    const top = 2;
    const steps = [
      `1. ${t("Open Discord on your phone")}`,
      `2. ${t("Settings > Scan QR code")}`,
      `3. ${t("Point the camera here")}`,
    ];
    const seconds = Math.max(0, Math.ceil(((qrExpiresAt ?? 0) - Date.now()) / 1000));
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    const countdown = t("Expires in {time}. A new code loads by itself.", { time: clock });
    if (seconds > 0) this.#host.wake(1000 - (Date.now() % 1000));
    if (modules.length + left > area.w || top + rows > area.h) {
      return this.#paintMessage(canvas, [
        t("The code does not fit into this window. Make it larger, or use email with Alt+Q."),
      ]);
    }
    // Black on white in every theme, or cameras cannot read it.
    for (let y = 0; y < rows; y++) {
      modules[2 * y]?.forEach((dark, x) => {
        const below = modules[2 * y + 1]?.[x] ?? false;
        canvas.raw(
          left + x,
          top + y,
          "▀",
          dark ? "#000000" : "#ffffff",
          below ? "#000000" : "#ffffff",
        );
      });
    }
    const beside = left + modules.length + 3;
    const room = area.w - beside - 1;
    if (room >= 24) {
      const lines = [...steps, "", countdown].flatMap((text) => wrapWords(text, room));
      lines.forEach((line, index) => canvas.text(beside, top + 2 + index, line, "text"));
      return;
    }
    const below = top + rows;
    const free = area.h - below;
    const lines = [countdown, ...(free > steps.length ? steps : [])].flatMap((text) =>
      wrapWords(text, area.w - 4),
    );
    lines.slice(0, free).forEach((line, index) => canvas.text(left, below + index, line, "text"));
  }
}
