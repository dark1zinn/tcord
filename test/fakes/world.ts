/** The account both fakes pretend to serve, and what tests can make happen on it. */

export const LOGIN = { login: "me@example.test", password: "correct horse" };
export const ME = { id: "1", username: "me" };
export const FRIEND = { id: "2", username: "friend", global_name: "A Friend" };
/** In the server, but not known before somebody looks for them. */
export const MEMBERS = [
  { id: "3", username: "bia", global_name: "Beatriz" },
  { id: "4", username: "bento", global_name: "Bento" },
];
/** What the friend tells about themselves. */
export const BIO = "Rust, **terminals** and coffee.";
export const GUILD = { id: "100", name: "Workshop" };
/** The channel with a history of `HISTORY` messages. */
export const GENERAL = "101";
export const QUIET = "102";
export const DIRECT = "200";
export const HISTORY = 60;

/** Ids of the messages in `GENERAL`, oldest first. */
export const MESSAGE_IDS = Array.from({ length: HISTORY }, (_, index) => String(1000 + index));

export interface World {
  /** A friend writes something. */
  receive(channelId: string, id: string, content: string, mentionsMe?: boolean): void;
  /** A friend reacts to a message, or takes that back. */
  friendReacts(channelId: string, messageId: string, emoji: string, added: boolean): void;
  /** A friend starts typing. */
  friendTypes(channelId: string): void;
  /** Refuse the next message sent with HTTP 500. */
  failNextSend(): void;
  /** Accept no more than a part of the next files, and wait; or do not any more. */
  holdUploads(held?: boolean): void;
  /** Stop answering requests. */
  hang(): void;
}

/** The members of the server as Discord lists them: groups with the people in them. */
export const CROWD = Array.from({ length: 250 }, (_, index) => ({
  id: String(7000 + index),
  username: `member${index}`,
}));
export const GROUPS = [
  { id: "online", people: [ME, FRIEND] },
  { id: "offline", people: [...MEMBERS, ...CROWD] },
];
export const ROWS = GROUPS.flatMap(({ id, people }) => [
  { group: id, count: people.length, person: null },
  ...people.map((person) => ({ group: id, count: 0, person })),
]);
/** Discord sends the list in parts of this size. */
export const PART = 100;
