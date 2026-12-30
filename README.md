# Tcord

Tcord is a keyboard-first Discord client for the terminal. The interface is TypeScript on
[Bun](https://bun.sh/) with [OpenTUI](https://github.com/anomalyco/opentui). A Rust engine owns
login, credentials, the connection to Discord, the chat model and media.

> [!IMPORTANT]
> **Tcord is early software.** You can log in, read and write; [ROADMAP.md](ROADMAP.md) says what
> comes next. The Python version that came before is kept, unmaintained, at the tag
> [`python-eol`](https://github.com/dark1zinn/tcord/tree/python-eol).

> [!WARNING]
> **Account risk.** Tcord is an unofficial client. It signs in with your normal Discord account
> and identifies itself to Discord as the web client. Discord does not authorise this. Accounts
> have been limited or suspended while using similar clients, and this could happen to yours,
> including permanently. Do not use an account you cannot afford to lose. Tcord never acts on
> its own: every message, reaction or upload is something you did.

## Use

`F1` shows every key, `Ctrl+K` goes to a channel, person or server, and `F2` opens the settings.
[docs/keymaps.md](docs/keymaps.md) lists all actions and how to change their keys.

Tcord speaks English, Brazilian Portuguese and Spanish. It follows the language of the system unless
the settings say otherwise.

| Command | What it does |
|---|---|
| `tcord` | Opens the interface |
| `tcord login [--qr]`, `tcord logout` | Logs in and out without it |
| `tcord doctor` | Checks the keyring, the terminal, pictures and the settings |
| `tcord config list`, `get`, `set`, `path`, `check` | Reads and changes the settings |
| `tcord completions bash`, `zsh`, `fish` | Prints completions for your shell |

To use the completions, write them where your shell looks for them:

```text
tcord completions bash > ~/.local/share/bash-completion/completions/tcord
tcord completions fish > ~/.config/fish/completions/tcord.fish
tcord completions zsh > ~/.zfunc/_tcord     # with fpath+=(~/.zfunc) before compinit
```

Tcord shows embeds, forwards, polls, reactions, system messages and the layouts of apps. `x` votes in
a poll and uses the buttons and menus of apps; forms that apps ask for are not possible yet. When
Discord sends something Tcord does not know, a label says so: nothing stays blank.

`Ctrl+F` searches messages, `p` shows what is pinned, `Alt+M` who is in the channel, `Alt+T` a thread
beside it, and `v` who wrote a message.

While you write, `@`, `#` and `:` complete people, roles, channels and emoji. The mouse works everywhere:
hover a message to react or reply. [docs/keymaps.md](docs/keymaps.md) has the details.

`Ctrl+O` attaches files, `Ctrl+V` a picture from the clipboard, and a file can be dropped on the terminal.
They are uploaded when you send the message. If that fails, neither the text nor the files are lost.

What you write without a connection is sent once it is back, in order. After 10 minutes Tcord no longer
does that by itself, and the message waits for you. The settings change the time, or leave every
message to you. When Tcord ends, whatever was not sent is in the text box the next time.

Mentions and direct messages raise a notification on your desktop, with the sender and the text of the
message. The settings can hide the text, ring the terminal's bell instead, or turn both off. Tcord
respects the mutes of your account: [docs/notifications.md](docs/notifications.md) says what counts
as unread, as a mention and as an alert. `Alt+I` opens the inbox with everything that waits.

Pictures need a terminal with kitty graphics, such as kitty or Ghostty, also inside tmux. Other
terminals show coarse ones or their names.

## Development

The Nix dev shell, entered through `direnv`, provides Rust, Bun 1.5.0 and `just`. Its inputs are
pinned with [tack](https://github.com/manic-systems/tack) in `.tack/pins.toml` instead of
`flake.lock`: `tack look` shows what is out of date and `tack update` moves the pins.

```text
just setup         # install packages and build the engine
just run           # run Tcord from the sources
just check         # everything CI checks
just build         # build dist/tcord-<system>, one file with everything inside
```

A file built in the Nix shell runs on that machine only, because it contains Nix's Bun.

| Path | Role |
|---|---|
| `src/` | The interface and the command line |
| `crates/tcord-node` | Makes the engine callable from TypeScript |
| `crates/tcord-engine` | Everything that talks to Discord or holds its data |
| `locale/` | Translations: Brazilian Portuguese and Spanish |

[AGENTS.md](AGENTS.md) has the rules between these layers.

Tests never talk to Discord. They run against small local servers and keep credentials in memory.

The Discord build number and Chrome version that Tcord identifies as are pinned in
`crates/tcord-engine/client-identity.json`. The weekly `Client identity` workflow opens a pull
request when they change. That needs the repository setting **Settings → Actions → General → Allow
GitHub Actions to create and approve pull requests**.

## Licence

Tcord is MIT licensed. Endcord, Concord, Discordo and Oxicord are references for behaviour only;
Tcord contains none of their code.
