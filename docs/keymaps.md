# Keys

Tcord is used with the keyboard; the mouse works too. `F1` shows every key that is in use, and the
last line of the screen shows the ones that matter right now.

- Letters write only in the text box. Everywhere else they move or act. `i` starts writing and
  `Esc` stops.
- `h` `j` `k` `l` and the arrow keys do the same.
- Keys with `Ctrl`, `Alt` or `F` also work while you write.
- `Space` shows a small menu of next keys. `Enter` on a message shows everything you can do with it.

## Completion

In the text box, `@` offers people and roles, `#` channels, and `:` with two letters emoji. `Up` and
`Down` choose, `Enter` or `Tab` inserts, and `Esc` closes the list. The box shows names; Discord gets
what they stand for.

## Members

`Alt+M` shows who is in the open channel, beside its messages. Only the part on screen is loaded.

| Key | What it does |
|---|---|
| `Enter` | Show the profile |
| `m` | Mention them in your message |
| `w` | Go to your conversation with them |
| `/` | Find somebody by name, also when they are not on screen |

## Threads

`t` on a message opens its thread beside the channel, with a text box of its own. The keys for messages
work there too. `Alt+T` goes to the thread and closes it, and `Alt+Z` shows it in place of the
channel. In a narrow window the thread covers the channel until you press `Esc`.

## Search

`/` in the messages, or `Ctrl+F` anywhere, searches the server or conversation you are in. Words can be
combined with filters, and `Tab` completes what follows them:

| Filter | Finds messages |
|---|---|
| `from:ana`, `from:me` | of somebody |
| `mentions:ana` | that mention somebody |
| `in:general` | in a channel |
| `has:link` | with a link, or `file`, `image`, `video`, `sound`, `sticker`, `embed`, `poll`, `forward` |
| `before:2026-12-24`, `after:`, `on:` | of a time; `today` and `yesterday` work too |
| `pinned:true` | that are pinned |

Names with spaces need quotes, as in `from:"Ana Maria"`. In the results, `Enter` opens a message in its
channel and `O` changes the order. The results are still there when you come back.

With "Copy of messages for search" in the settings, Tcord also searches the messages it has loaded
before: at once, and without a connection. The copy is off unless you turn it on, because it holds
private messages as plain text. It is `~/.cache/tcord/messages.db`, only you can read it, and it takes
at most 64 MB. What is deleted on Discord leaves the copy once Tcord hears of it. Turning the setting off or
logging out deletes the file.

## Files

`Ctrl+O` attaches a file by its path, and so does dropping one on the terminal. `Ctrl+V` attaches a
picture or files from the clipboard, and `Alt+O` lists the files of the message, to remove them or hide
them behind a spoiler. A long pasted text can be sent as a file.

Files leave your computer when you send the message, not before. If that fails, the message stays with
its text and files, and `R` tries again.

## Mouse

- A message under the mouse shows what you can do with it on its right: react, reply, edit, and more.
- The right button opens the menu of a message, a channel or a server.
- A click opens links, pictures, threads, spoilers and answered messages, adds or takes back a
  reaction, and puts the cursor into the text you write. The keys in the last line can be clicked too.
- A click on a name shows who that is. One on the answer of a poll asks before it votes; one on a
  button of an app uses it right away.
- A link shows its address in the last line before you click it.
- Drag the line beside the channel list to change its width. The wheel scrolls.

While Tcord uses the mouse, hold `Shift` to select text in your terminal. To leave the mouse to the
terminal, turn off "Use the mouse" in the settings, or run `tcord config set navigation.mouse false`.

## Presets

Choose one in the settings (`F2`) or in `settings.toml`. The presets `vim` and `helix` change a few
keys of `standard`.

## Changing keys

Each entry replaces **all** keys of that action:

```toml
[navigation]
preset = "vim"

[keymap]
"message.reply" = ["r", "ctrl+r"]
"cursor.bottom" = ["G", "g e"]
```

- Modifiers come first: `ctrl+`, `alt+`, `shift+`. For letters, write the capital instead of `shift+`.
- A space separates the keys of a sequence, such as `g g`. It must be finished within a second.
- Tcord ignores an entry with an unknown action, an invalid key, or a key that is taken, and says so
  when it starts.
- Do not use `ctrl+i`, `ctrl+m`, `ctrl+h` and `ctrl+[`: most terminals send the same for `Tab`,
  `Enter`, `Backspace` and `Esc`.

## Actions

| Action | What it does | Where | standard | vim | helix |
|---|---|---|---|---|---|
| `app.switcher` | Go to a channel, person or server | everywhere | `ctrl+k` | same | same |
| `app.palette` | All commands | everywhere | `ctrl+p` | `ctrl+p`, `:` | `ctrl+p`, `:` |
| `app.inbox` | Inbox: mentions, unread channels and threads | everywhere | `alt+i`, `f4` | same | same |
| `app.help` | Keyboard shortcuts | everywhere | `f1`, `?` | same | same |
| `app.settings` | Settings | everywhere | `f2` | same | same |
| `app.quit` | Quit | everywhere | `ctrl+q` | same | same |
| `app.logout` | Log out | everywhere | — | same | same |
| `app.leader` | Show the next keys | not while writing | `space` | same | same |
| `channel.next_unread` | Next unread, mentions first | everywhere | `alt+a`, `f3`, `n` | same | same |
| `channel.prev_unread` | Previous unread | everywhere | `shift+f3`, `N` | same | same |
| `channel.next` | Next channel | everywhere | `alt+down`, `J` | same | same |
| `channel.prev` | Previous channel | everywhere | `alt+up`, `K` | same | same |
| `history.back` | Back | everywhere | `alt+left`, `H` | same | same |
| `history.forward` | Forward | everywhere | `alt+right`, `L` | same | same |
| `guild.next` | Next server | everywhere | `ctrl+alt+down` | `ctrl+alt+down`, `g t` | `ctrl+alt+down`, `g n` |
| `guild.prev` | Previous server | everywhere | `ctrl+alt+up` | `ctrl+alt+up`, `g T` | `ctrl+alt+up`, `g p` |
| `guild.direct` | Direct Messages | everywhere | — | same | same |
| `focus.next` | Next pane | everywhere | `f6`, `tab` | same | same |
| `focus.prev` | Previous pane | everywhere | `shift+f6`, `shift+tab` | same | same |
| `focus.servers` | Servers | everywhere | `alt+s`, `alt+1` | same | same |
| `focus.channels` | Channels | everywhere | `alt+c`, `f7`, `alt+2` | same | same |
| `focus.messages` | Messages | everywhere | `alt+3` | same | same |
| `focus.composer` | Write a message | everywhere | `i`, `alt+4` | `i`, `a`, `alt+4` | `i`, `a`, `alt+4` |
| `app.search` | Search messages | everywhere | `ctrl+f` | same | same |
| `message.search` | Search messages | messages | `/` | same | same |
| `channel.pins` | Pinned messages | not while writing | `p` | same | same |
| `channel.members` | Members | everywhere | `Alt+M` `F8` | same | same |
| `channel.thread` | Thread beside the messages | everywhere | `Alt+T` | same | same |
| `attach.file` | Attach a file | everywhere | `ctrl+o` | same | same |
| `attach.paste` | Paste a picture or files from the clipboard | everywhere | `ctrl+v` | same | same |
| `attach.list` | Files of the message | everywhere | `alt+o` | same | same |
| `layout.zoom` | Messages in full width | everywhere | `alt+z` | same | same |
| `cursor.down` | Move down | not while writing | `j`, `down` | same | same |
| `cursor.up` | Move up | not while writing | `k`, `up` | same | same |
| `cursor.left` | Pane to the left, or collapse | not while writing | `h`, `left` | same | same |
| `cursor.right` | Pane to the right, or open | not while writing | `l`, `right` | same | same |
| `cursor.top` | Go to the top | not while writing | `g g`, `home` | same | same |
| `cursor.bottom` | Go to the bottom | not while writing | `G`, `end` | same | `G`, `g e`, `end` |
| `half.down` | Half a page down | not while writing | `ctrl+d` | same | same |
| `half.up` | Half a page up | not while writing | `ctrl+u` | same | same |
| `page.down` | Page down | not while writing | `pagedown` | same | same |
| `page.up` | Page up | not while writing | `pageup` | same | same |
| `item.open` | Open | not while writing | `enter` | same | same |
| `item.back` | Back one step | not while writing | `escape` | same | same |
| `channel.mute` | Mute the marked channel or server | not while writing | `z` | same | same |
| `channel.mark_read` | Mark as read | not while writing | `m` | same | same |
| `guild.mark_read` | Mark the server as read | not while writing | `M` | same | same |
| `channels.filter` | Filter the channels | channel list | `/` | same | same |
| `message.reply` | Reply | messages | `r` | same | same |
| `message.profile` | Profile of the author | messages | `v` | same | same |
| `message.use` | Vote, or use the buttons of an app | messages | `x` | same | same |
| `message.pin` | Pin the message, or unpin it | messages | `P` | same | same |
| `message.react` | Add a reaction | messages | `+` | same | same |
| `message.thread` | Open the thread | messages | `t` | same | same |
| `message.edit` | Edit your message | messages | `e` | same | `c` |
| `message.delete` | Delete your message | messages | `d`, `delete` | `d d`, `delete` | same |
| `message.copy` | Copy the text | messages | `y` | same | same |
| `message.copy_link` | Copy the link to the message | messages | `Y` | same | same |
| `message.open` | Open a link or file | messages | `o` | same | same |
| `message.goto_reply` | Go to the replied message | messages | `s` | same | same |
| `message.retry` | Try again | messages | `R` | same | same |
| `message.mark_unread` | Mark as unread from here | messages | `u` | same | same |
| `composer.send` | Send | text box | `enter` | same | same |
| `composer.newline` | New line | text box | `ctrl+j`, `shift+enter`, `alt+enter` | same | same |
| `composer.cancel` | Cancel, or leave the text box | text box | `escape` | same | same |
| `composer.edit_last` | Edit your last message, when the box is empty | text box | `up` | same | same |
