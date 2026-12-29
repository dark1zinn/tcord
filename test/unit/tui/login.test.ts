import { describe, expect, test } from "bun:test";
import { TestApp } from "../../fakes/app.ts";
import { LOGIN } from "../../fakes/world.ts";

const QR_URL = `https://discord.com/ra/${"a".repeat(43)}`;

const focusedLabel = (tcord: TestApp): string[] => {
  void tcord.text;
  const bold = 1;
  return (
    tcord.surface
      .cells()
      // Without the line of hints.
      .slice(0, -1)
      .map((row) =>
        row
          .filter(({ attributes, fg }) => attributes === bold && fg === tcord.app.theme.accent)
          .map(({ text }) => text)
          .join(""),
      )
      .filter(Boolean)
  );
};

test("the risk is explained once, before the first login", async () => {
  await using tcord = await TestApp.startFresh({ width: 80, height: 24 });
  await tcord.shows("Before you log in", "cannot afford to lose", "[ I understand ]");
  tcord.type("x");
  expect(tcord.text).not.toContain("Password");
  tcord.press("enter");
  await tcord.shows("Password");
  await tcord.until("the note about it", () => Bun.file(tcord.paths.riskSeen).size > 0);
});

describe("email and password", () => {
  test("the whole form, its error and the hints fit into 80x24", async () => {
    await using tcord = await TestApp.start({ width: 80, height: 24 });
    await tcord.shows("Email or phone number");
    tcord.type(LOGIN.login);
    tcord.press("enter");
    tcord.type("wrong");
    expect(tcord.text).toContain("•••••");
    expect(tcord.text).not.toContain("wrong");
    tcord.press("enter");
    await tcord.shows("! Login or password is invalid.");
    for (const text of [
      "[ Email ]",
      "QR code",
      LOGIN.login,
      "[x] Keep me logged in",
      "[ Log in ]",
    ]) {
      expect(tcord.text).toContain(text);
    }
    expect(tcord.row("Ctrl+Q quit")).toStartWith(" Enter log in   Tab next field   Alt+Q use a QR");
  });

  test("a wrong password can be corrected", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("Password");
    tcord.type(LOGIN.login);
    tcord.press("tab");
    tcord.type(`${LOGIN.password}x`);
    tcord.press("enter");
    await tcord.shows("invalid");
    tcord.press("backspace", "enter");
    await tcord.shows("No channel is open yet.");
  });

  test("an incomplete form says what is missing", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("Password");
    tcord.press("tab", "enter");
    expect(tcord.text).toContain("Enter your email or phone number and password.");
    expect(tcord.engine.auth().kind).toBe("waitingForCredentials");
  });

  test("the keyboard and the mouse reach everything", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("Password");
    const seen: string[] = [];
    for (let step = 0; step < 4; step++) {
      seen.push(focusedLabel(tcord).at(-1) ?? "");
      tcord.press("tab");
    }
    expect(seen).toEqual([
      "Email or phone number",
      "Password",
      "[x] Keep me logged in (saved in the system keyring)",
      "[ Log in ]",
    ]);
    expect(focusedLabel(tcord)).toContain("Email or phone number");
    tcord.press("shift+tab");
    expect(focusedLabel(tcord)).toContain("[ Log in ]");
    tcord.click("Password");
    tcord.type("abc");
    expect(tcord.text).toContain("•••");
    // The cursor stands behind what was typed.
    const row = tcord.text.split("\n").findIndex((line) => line.includes("•••"));
    const column = tcord.text.split("\n")[row]!.indexOf("•••");
    expect(tcord.cursor).toEqual({ x: column + 3, y: row });
  });

  test("the login is kept only if the user wants that", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("[x] Keep me logged in");
    tcord.press("tab", "tab", "space");
    expect(tcord.text).toContain("[ ] Keep me logged in");
    await tcord.until("the setting", () => Bun.file(tcord.paths.settings).size > 0);
    expect(await Bun.file(tcord.paths.settings).text()).toContain("remember_session = false");
  });
});

describe("the second factor", () => {
  test("is asked for, and a wrong code can be repeated", async () => {
    await using tcord = await TestApp.start({
      width: 80,
      height: 24,
      engine: (engine) => (engine.secondFactors = ["totp", "sms"]),
    });
    await tcord.shows("Password");
    await tcord.signIn();
    await tcord.shows("Two-factor authentication", "[ Authenticator app ]", "SMS");
    tcord.type("000000");
    tcord.press("enter");
    await tcord.shows("! Invalid code. Try again.");
    tcord.type("123456");
    tcord.press("enter");
    await tcord.shows("No channel is open yet.");
    expect(tcord.engine.calls).toEqual(["submitMfa totp", "submitMfa totp"]);
  });

  test("can come by SMS", async () => {
    await using tcord = await TestApp.start({
      engine: (engine) => (engine.secondFactors = ["totp", "sms"]),
    });
    await tcord.shows("Password");
    await tcord.signIn();
    await tcord.shows("[ Authenticator app ]");
    tcord.press("shift+tab", "right");
    await tcord.shows("[ SMS ]", "[ Send SMS code ]");
    tcord.press("tab", "enter");
    await tcord.shows("Code sent to +******89");
    tcord.type("123456");
    tcord.press("enter");
    await tcord.shows("No channel is open yet.");
    expect(tcord.engine.calls).toEqual(["submitMfa sms"]);
  });

  test("can be left again", async () => {
    await using tcord = await TestApp.start({
      engine: (engine) => (engine.secondFactors = ["backup"]),
    });
    await tcord.shows("Password");
    await tcord.signIn();
    await tcord.shows("[ Backup code ]");
    tcord.press("escape");
    await tcord.shows("Email or phone number");
  });
});

describe("the QR code", () => {
  /** Read the code from the screen: one bit for each square. */
  function squares(tcord: TestApp): string[] {
    void tcord.text;
    return tcord.surface
      .cells()
      .map((row) => row.filter(({ text }) => text === "▀"))
      .filter((row) => row.length > 0)
      .flatMap((row) => [
        row.map(({ fg }) => (fg === "#000000" ? "#" : " ")).join(""),
        row.map(({ bg }) => (bg === "#000000" ? "#" : " ")).join(""),
      ]);
  }

  test("with its countdown fits into 80x24, dark on light", async () => {
    await using tcord = await TestApp.start({ width: 80, height: 24 });
    await tcord.shows("Password");
    tcord.press("alt+q");
    await tcord.shows("Generating QR code…");
    tcord.engine.progress({ qrUrl: QR_URL, qrExpiresAt: Date.now() + 102_000 });
    await tcord.shows("Expires in 1:4", "1. Open Discord on your phone", "Alt+Q use email");
    const code = squares(tcord);
    // The three large corners every code has, two light squares from the edge.
    expect(code[2]).toStartWith("  ####### ");
    expect(code[2]).toEndWith(" #######  ");
    expect(code[3]).toStartWith("  #     # ");
    expect(code.at(0)?.trim()).toBe("");
    expect(code[0]).toHaveLength(37);
  });

  test("says so when it does not fit", async () => {
    await using tcord = await TestApp.start({ width: 50, height: 16 });
    await tcord.shows("Password");
    tcord.press("alt+q");
    tcord.engine.progress({ qrUrl: QR_URL, qrExpiresAt: Date.now() + 60_000 });
    await tcord.shows("does not fit");
    tcord.press("alt+q");
    await tcord.shows("Password");
    expect(tcord.engine.auth().kind).toBe("waitingForCredentials");
  });

  test("follows what happens on the phone", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("Password");
    tcord.press("alt+q");
    const qrUser = { id: "1", username: "mary", discriminator: "0", avatar: null };
    tcord.engine.progress({ qrUrl: QR_URL, qrExpiresAt: Date.now() + 60_000, qrUser });
    await tcord.shows("logging in as mary");
    tcord.engine.progress({
      kind: "waitingForCredentials",
      failure: "qrCancelled",
      qrUrl: null,
      qrUser: null,
    });
    await tcord.shows("QR login was cancelled.", "Press Enter for a new code.");
    tcord.press("enter");
    await tcord.shows("Generating QR code…");
    expect(tcord.engine.calls).toEqual(["startQr", "startQr"]);
  });

  test("is replaced by itself when it ran out", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("Password");
    tcord.press("alt+q");
    tcord.engine.progress({ qrUrl: QR_URL, qrExpiresAt: Date.now() });
    await tcord.until("the code", () => tcord.app.session.connection.auth.qrUrl !== null);
    tcord.engine.progress({ kind: "waitingForCredentials", failure: "qrExpired", qrUrl: null });
    await tcord.until("a second request", () => {
      void tcord.text;
      return tcord.engine.calls.length === 2;
    });
    void tcord.text;
    expect(tcord.engine.calls).toEqual(["startQr", "startQr"]);
  });
});

describe("connecting", () => {
  test("can be cancelled and tried again", async () => {
    await using tcord = await TestApp.start({ width: 60, height: 16 });
    await tcord.shows("Password");
    tcord.engine.hang();
    tcord.engine.progress({ kind: "authenticated", sessionPersisted: true });
    await tcord.shows("Connecting to Discord…", "Esc cancel");
    tcord.press("escape");
    await tcord.shows("! Not connected.", "r try again", "l use another account");
    tcord.engine.recover();
    tcord.press("r");
    await tcord.shows("No channel is open yet.");
  });

  test("an ended session says why", async () => {
    await using tcord = await TestApp.online();
    await tcord.shows("No channel is open yet.");
    tcord.engine.expire();
    await tcord.shows("Your session expired. Please log in again.", "Password");
  });

  test("Ctrl+Q leaves from everywhere, Ctrl+C says how", async () => {
    await using tcord = await TestApp.start();
    await tcord.shows("Password");
    tcord.press("ctrl+c");
    expect(tcord.text).toContain("Ctrl+Q quits Tcord.");
    expect(tcord.quit).toBe(false);
    tcord.press("ctrl+q");
    expect(tcord.quit).toBe(true);
  });
});

test("a window that is too small says so", async () => {
  await using tcord = await TestApp.start({ width: 20, height: 5 });
  expect(tcord.text).toContain("Tcord needs a window");
});
