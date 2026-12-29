/** What everybody has to know before the first login. The README says the same. */
import { msg } from "./i18n.ts";

export const RISK = msg(
  "Tcord is an unofficial client. It signs in with your normal Discord account and identifies itself to Discord as the web client. Discord does not authorise this. Accounts have been limited or suspended while using similar clients, and this could happen to yours, including permanently. Do not use an account you cannot afford to lose. Tcord never acts on its own: every message, reaction or upload is something you did.",
);
