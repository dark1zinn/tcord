/** `tcord self-test`: shows that a build works. Never uses the keyring or a real account. */
import { type EngineOptions, openEngine } from "../engine/client.ts";
import type { EnginePort } from "../engine/port.ts";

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

/** `server` is the address of a test server such as test/fakes/discord.ts. */
export async function selfTest(server?: string): Promise<number> {
  const options: EngineOptions = { memoryStore: true };
  if (server !== undefined) {
    options.apiBase = server;
    options.gatewayUrl = `${server.replace(/^http/, "ws")}/gateway?v=9&encoding=json`;
  }
  let engine: EnginePort | undefined;
  for (const [name, run] of server === undefined ? OFFLINE : [...OFFLINE, ...ONLINE]) {
    try {
      engine ??= openEngine(options);
      await run(engine);
      console.log(`ok      ${name}`);
    } catch (error) {
      console.log(`failed  ${name}: ${error instanceof Error ? error.message : String(error)}`);
      engine?.close();
      return 1;
    }
  }
  engine?.close();
  return 0;
}
