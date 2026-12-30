# What counts as news

Tcord follows the notification settings of your Discord account. You can change them in any Discord
app; muting also works in Tcord with `z`. This page says what Tcord does, so that you can compare it
with the official app.

- **Unread** means a dot, a place in the "Unread" list, and a stop for `n` (next unread).
- **Count** is the number beside a channel, server or conversation, and in the title of the window.
- **Alert** is the desktop notification or the bell.

| What arrives | Unread | Count | Alert |
|---|---|---|---|
| A message in a server channel | yes | no | no |
| A direct message, also in a group | yes | yes | yes |
| A mention of you, by name or by answering you | yes | yes | yes |
| `@everyone`, `@here` or one of your roles | yes | yes | yes |
| The same, while the server suppresses them | yes | no | no |
| A message in a muted channel, category or server | no | no | no |
| A mention of you there | yes | yes | no |
| A message in a muted conversation | no | no | no |
| A message in a thread you joined | yes | no | no |
| A message in a thread you did not join | no | no | no |
| A mention of you in a place set to "Nothing" | yes | yes | no |
| A mention sent with `@silent` | yes | yes | no |
| A mention from somebody you blocked or ignore | yes | no | no |
| Anything while your status is "Do Not Disturb" | as above | as above | no |
| Anything in the channel you are looking at | read after a second | cleared | no |

More rules:

- A mute with a duration ends by itself, at most 30 seconds late.
- Being read is shared: what you read elsewhere is read in Tcord, and the other way around.
- `u` marks a message and what follows as unread. It stays so until you leave the channel and come
  back.
- If you separated "unread" from "notifications" in the official app, channels set to "Only mentions"
  are unread only when you are mentioned. Tcord follows explicit choices only.

## Checking it against the official app

These rules come from [community documentation](https://docs.discord.food/topics/read-state) and
Discord's help pages, not from tests with a real account. To check one, open both apps with the same
account and let a friend write to you, one row of the table at a time. Please
[report](https://github.com/dark1zinn/tcord/issues) every row that differs.

Known differences:

- The official app can also alert you to every message of a channel. Tcord alerts you only to
  mentions and direct messages.
- A notification does not open Tcord when you click it, and stays when you read the message elsewhere.
- Tcord notices whether its window has the keyboard only if the terminal says so. In tmux that needs
  `set -g focus-events on`.
