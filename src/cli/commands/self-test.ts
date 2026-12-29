/** `tcord self-test`: shows that a build works. Never uses the keyring or a real account. */
import { defineCommand } from "citty";
import { openEngine } from "../../engine/client.ts";
import type { EnginePort } from "../../engine/port.ts";
import { CliError, type Context } from "../context.ts";

type Step = [name: string, run: (engine: EnginePort) => Promise<unknown> | unknown];

const OFFLINE: Step[] = [
  [
    "the engine answers",
    (engine) => check(engine.auth().kind === "loggedOut" && engine.guilds().length === 0),
  ],
];

/** The first channel of the test server that can be written in. */
const channel = (engine: EnginePort): string => {
  const items = engine.guilds().flatMap((guild) => engine.guildChannels(guild.id));
  const found = items.find((item) => item.writable);
  check(found !== undefined);
  return found?.id ?? "";
};

const ONLINE: Step[] = [
  [
    "logging in",
    async (engine) => {
      const { failure } = await engine.loginPassword("self-test@example.test", "self-test");
      if (failure) throw new Error(failure);
      check(engine.auth().kind === "authenticated");
    },
  ],
  ["connecting", (engine) => engine.connect()],
  [
    "reading messages",
    async (engine) => {
      await engine.loadHistory(channel(engine));
      check(engine.history(channel(engine)).messages.length > 0);
    },
  ],
  [
    "sending a message",
    async (engine) => {
      await engine.send(channel(engine), "self-test");
      const last = engine.history(channel(engine)).messages.at(-1);
      check(last?.state === "sent" && last.content === "self-test");
    },
  ],
  ["logging out", async (engine) => check((await engine.logout()).kind === "loggedOut")],
];

function check(holds: boolean): void {
  if (!holds) throw new Error("unexpected answer");
}

/** With a test server, also try everything that needs one. */
export const selfTest = ({ engine: server }: Context) =>
  defineCommand({
    meta: { description: "Check that this build works, without an account" },
    async run() {
      const engine = openEngine({ memoryStore: true, ...server });
      try {
        for (const [name, run] of server.apiBase ? [...OFFLINE, ...ONLINE] : OFFLINE) {
          try {
            await run(engine);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new CliError(`failed  ${name}: ${reason}`);
          }
          console.log(`ok      ${name}`);
        }
      } finally {
        engine.close();
      }
    },
  });
