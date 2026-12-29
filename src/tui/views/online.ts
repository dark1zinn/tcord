/** Stands in for the chat screen. */
import { t } from "../../core/i18n.ts";
import type { Canvas } from "../canvas.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";

export class Online implements Layer {
  readonly #host: Host;

  constructor(host: Host) {
    this.#host = host;
  }

  paint(canvas: Canvas): void {
    const { user } = this.#host.session.connection.auth;
    const name = user?.globalName ?? user?.username ?? "";
    canvas.text(2, 1, t("Logged in as {name}.", { name }), "text");
    canvas.text(2, 3, t("The chat screen is not built yet."), "muted");
  }

  key(key: Key): void {
    if (key === "l") void this.#host.session.logout();
  }

  hints(): Hint[] {
    return [{ keys: "l", text: t("log out") }, ...this.#host.commonHints()];
  }
}
