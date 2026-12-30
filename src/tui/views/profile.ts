/** Who somebody is. */
import { t } from "../../core/i18n.ts";
import type { ChannelItem } from "../../engine/generated/ChannelItem.ts";
import type { Row } from "../../render/line.ts";
import { textRow } from "../../render/page.ts";
import { isRunning, profileRows } from "../../render/profile.ts";
import type { Person } from "../../session/person.ts";
import type { Canvas } from "../canvas.ts";
import type { Key } from "../keymap/keys.ts";
import type { Hint, Host, Layer } from "../layer.ts";
import { paintPopup } from "../menu.ts";
import { paintSpans, textOptions } from "../parts.ts";

/** Where the card sends the user. */
export interface Destination {
  open(item: ChannelItem): void;
}

const COLUMNS = 56;

export class ProfileView implements Layer {
  readonly #host: Host;
  readonly #person: Person;
  readonly #destination: Destination;
  #top = 0;
  #page = 1;

  constructor(host: Host, person: Person, destination: Destination) {
    this.#host = host;
    this.#person = person;
    this.#destination = destination;
  }

  key(key: Key): void {
    switch (key) {
      case "escape":
      case "q":
        return this.#host.remove(this);
      case "m":
        return this.#write();
      case "y": {
        const { profile } = this.#person;
        if (profile) this.#host.copy(profile.user.username);
        return;
      }
      case "down":
      case "j":
        this.#top += 1;
        return;
      case "up":
      case "k":
        this.#top -= 1;
        return;
      case "pagedown":
      case "ctrl+d":
        this.#top += this.#page;
        return;
      case "pageup":
      case "ctrl+u":
        this.#top -= this.#page;
        return;
      default:
        return;
    }
  }

  /** Go to the conversation with them. Starting one is not possible yet. */
  #write(): void {
    const { session, notify } = this.#host;
    const conversation = session.view
      .channels(null)
      .find(({ kind, recipients }) => kind === "dm" && recipients[0]?.id === this.#person.id);
    if (!conversation) return notify(t("You have no conversation with them yet."), "info");
    this.#host.remove(this);
    this.#destination.open(conversation);
  }

  hints(): Hint[] {
    return [
      { keys: "m", text: t("message") },
      { keys: "y", text: t("copy the username") },
      { keys: "Esc", text: t("close") },
    ];
  }

  #rows(canvas: Canvas, columns: number): Row[] {
    const { profile, presence, isLoading, failure } = this.#person;
    const rows = profile
      ? profileRows(profile, presence, {
          ...textOptions(this.#host, canvas, columns),
          background: canvas.theme.surface,
        })
      : [];
    const note = isLoading ? t("Loading…") : failure;
    if (note) {
      if (rows.length > 0) rows.push(textRow());
      rows.push(textRow({ text: note, fg: isLoading ? "muted" : "error" }));
    }
    return rows;
  }

  paint(canvas: Canvas): void {
    const host = this.#host;
    const columns = Math.min(COLUMNS, canvas.area.w - 4);
    const rows = this.#rows(canvas, columns);
    const title = this.#person.profile?.name ?? t("Profile");
    const inner = paintPopup(canvas, title, columns, rows.length, {
      close: () => host.remove(this),
    });
    this.#page = Math.max(1, inner.h - 1);
    this.#top = Math.max(0, Math.min(this.#top, rows.length - inner.h));
    canvas.hit({ rect: inner, wheel: (direction) => (this.#top += direction) });
    canvas.clip(inner, () => {
      rows
        .slice(this.#top, this.#top + inner.h)
        .forEach((row, index) => paintSpans(canvas, host, row, inner.x, inner.y + index));
    });
    if (isRunning(this.#person.presence)) host.wake(1000);
  }
}
