/** Something `tcord doctor` looked at. */
export interface Finding {
  name: string;
  /** `info` is neither good nor bad. */
  state: "ok" | "info" | "problem";
  text: string;
  /** What can be done about it. */
  advice?: string;
}
