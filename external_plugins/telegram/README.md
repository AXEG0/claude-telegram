# Telegram

Connect a Telegram bot to Claude Code. The plugin's MCP server logs into
Telegram as a bot and forwards your messages to the Claude Code session, and
Claude answers through tools to reply, react, edit its messages and fetch
attachments.

This is AXEG0's fork of Anthropic's Telegram plugin. It shows typing for the
whole turn, tells you when Claude may be stuck and when it is back, streams concurrent
subagents and background shells in one live message, joins a burst of messages
into one, passes Claude what a message replies to, and passes on the new text
of a message you edit and your reactions to the bot's messages. It lets Claude
talk to another bot, and sends you the live message and alerts that would go to
that bot. With rich messages on, it sends replies as Telegram rich
messages, and with an OpenAI key, it transcribes voice messages. It keeps its
state in `~/.claude/channels/telegram/`, the same directory as the official
plugin, so a token and pairing carry over. Run one of the two at a time, as both
poll the same bot.

## Prerequisites

- [Bun](https://bun.sh): the MCP server and the plugin's hooks run on Bun. Install with `curl -fsSL https://bun.sh/install | bash`.

## Quick setup

> The default pairing flow for a single-user DM bot. See [ACCESS.md](./ACCESS.md) for groups and multi-user setups.

**1. Create a bot with BotFather.**

Open a chat with [@BotFather](https://t.me/BotFather) on Telegram and send `/newbot`. BotFather asks for two things:

- **Name**: the display name shown in chat headers (anything, spaces allowed).
- **Username**: a unique handle ending in `bot` (e.g. `my_assistant_bot`). This becomes your bot's link: `t.me/my_assistant_bot`.

BotFather replies with a token that looks like `123456789:AAHfiqksKZ8...`. Copy all of it, including the leading number and colon.

**2. Install the plugin.**

```sh
claude plugin marketplace add AXEG0/claude-telegram
claude plugin install telegram@claude-telegram
```

With the official plugin installed as well, disable it, so that one server polls the bot:

```sh
claude plugin disable telegram@claude-plugins-official
```

**3. Give the server the token.**

In a Claude Code session:

```
/telegram:configure 123456789:AAHfiqksKZ8...
```

This writes `TELEGRAM_BOT_TOKEN=...` to `~/.claude/channels/telegram/.env`. You can also write that file by hand, or set the variable in your shell environment. See [Configuration](#configuration) for the other settings.

**4. Start Claude Code with the channel.**

```sh
claude --dangerously-load-development-channels plugin:telegram@claude-telegram
```

`--channels` loads the channel plugins on Claude Code's approved list, and this plugin loads through `--dangerously-load-development-channels`, which Claude Code asks you to confirm at each start.

**5. Pair.**

With Claude Code running from the previous step, DM your bot on Telegram. It replies with a pairing code. When the bot stays silent, check that the session runs with the flag from step 4 and that the official plugin is disabled. In your Claude Code session:

```
/telegram:access pair <code>
```

Your next DM reaches Claude. Pairing looks up your numeric user ID for you.

**6. Lock it down.**

Pairing is for capturing IDs. Once you're in, switch to `allowlist`, so that strangers get no pairing-code replies. Ask Claude in your terminal session, or run `/telegram:access policy allowlist` directly.

## Configuration

The server reads `.env` in its state directory when it starts, so a change takes effect after `/reload-plugins` or a session restart. The state directory is `~/.claude/channels/telegram/`, or `channels/telegram/` under `CLAUDE_CONFIG_DIR` when that is set, or `TELEGRAM_STATE_DIR`. The file holds one `NAME=value` per line, with the value unquoted. A variable set in the shell environment takes precedence over the file.

| Variable | Effect |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | The bot's token, written by `/telegram:configure`. |
| `TELEGRAM_RICH_MESSAGES` | `true` sends replies and edits as [rich messages](#rich-messages). |
| `TELEGRAM_STT_OPENAI_KEY` | An OpenAI API key, which turns on [speech to text](#voice-messages). |
| `TELEGRAM_STT_MODEL` | The transcription model, `gpt-transcribe` unless set. |
| `TELEGRAM_STT_LANGUAGES` | Languages to pin, comma-separated, such as `en,zh`. |
| `TELEGRAM_STUCK_MINUTES` | Minutes a turn goes without activity before the [stuck notice](#stuck-alerts), `10` unless set. |
| `TELEGRAM_ALERT_CHAT` | The owner's chat ID, the owner's own user ID. It turns on the [idle alert](#stuck-alerts) and receives it, the [permission prompts](#permission-prompts), which only the owner answers, the notices of what the permission hook allowed, and the notices that would go to [another bot](#other-bots), the [failure notice](#failed-turns) included. It also names whose own words come back when they reach a working session (see [While Claude works](#while-claude-works)). |
| `TELEGRAM_ALERT_IDLE_MINUTES` | Minutes the session goes without activity before the idle alert, `45` unless set. |
| `TELEGRAM_ACCESS_MODE` | `static` pins access to `access.json` as it was at start; see [ACCESS.md](./ACCESS.md). |
| `TELEGRAM_STATE_DIR` | The state directory, set in the shell environment. A directory per instance runs several bots on one machine, each with its own token and allowlist. |

## Access control

See **[ACCESS.md](./ACCESS.md)** for DM policies, groups, mention detection, delivery config, skill commands, and the `access.json` schema.

Quick reference: IDs are **numeric user IDs** (get yours from [@userinfobot](https://t.me/userinfobot)). The default policy is `pairing`. `ackReaction` accepts Telegram's fixed set of reaction emoji.

To admit a group, add the bot to it, send `/group` to the bot in your private chat with it and pick the group: the bot answers with the `/telegram:access group add <id>` line to run in Claude Code, and keeps nothing. Only a sender on `allowFrom` gets the button. For a group Telegram moved, the command a send to its old ID names, as the next paragraph says, keeps the old group's settings, which the picked line does not; see [ACCESS.md](./ACCESS.md#groups).

A send, edit or reaction to a group Telegram moved to a new ID, as it does when a group becomes a supergroup, fails naming the new ID and the command that allowlists it with the old group's settings, and asks that the old ID stay on the allowlist, so a later send to it still names the new one; once the new ID is allowlisted, such a send says a new message goes there; see [ACCESS.md](./ACCESS.md#groups).

## Other bots

Another bot reaches Claude through this one, and Claude writes back to it, when
both bots have bot-to-bot communication on in BotFather and the other bot is on
this one's allowlist. Whom the other bot answers is up to it: another copy of
this plugin answers the bots on its own allowlist, and a bridge that pairs by
code answers a new sender with a pairing code. Its messages arrive like
anyone's, with its username in `user`.

Only the owner adds another bot, in the terminal, with its numeric ID and its
username:

```
/telegram:access bot <id> @username
```

The ID goes on the allowlist, and the username into `botUsernames` in
`access.json` (see [ACCESS.md](./ACCESS.md#other-bots)). Chat IDs are numeric:
the tools refuse a `chat_id` that is not, a username included, and Claude
cannot add a bot itself. A numeric `chat_id` that is not on the allowlist is
refused with the command that adds it, the ID filled in:
`/telegram:access group add <id>` for a negative ID, which is a group's or a
channel's. For a positive ID it names `/telegram:access allow <id>` for a
person, who is reached once they have written to this bot in a private chat,
or `/telegram:access bot <id> @username` for another bot: the one that fits a
chat the server has heard from or looked up since it started, such as in a
group, and both otherwise, since the ID alone cannot tell the two apart.

Telegram delivers a message from one bot to another when it names the receiving
bot by `@username`. Sent to the bot's numeric ID before a message by username
has passed between the two, it is accepted and never arrives. So `reply` takes
a numeric `chat_id` as for anyone, and sends to a bot by its username, files
included: Claude passes back the `chat_id` of the bot's message, or the numeric
ID of an allowlisted bot. The server knows a chat is a bot's, with its
username, from Telegram's `is_bot` on a message from it since the server
started. For any other private chat, it asks Telegram with `getChatMember` and
keeps the answer; a lookup that fails is asked again at the next reply or edit.

For a bot that has never written to this one, Telegram answers `getChatMember`
with "chat not found". The server then opens the chat by the username stored
with `bot`, and the username serves only that: the reply goes out only when
Telegram returns the allowlisted ID for that username, then describes the chat
as a bot, and returns the same ID for the username it gives the bot, which the
reply goes to. The [server's log](#server-log) shows `opened chat <id> by @<username>`. A check that
fails sends nothing, and the reply fails with an error that names the IDs
involved and no text Telegram returned. A stored username that is not a bot's
username, that leads to another chat, or that Telegram refuses to open with a
400, fails naming the command that replaces it,
`/telegram:access bot <id> @username`. Without a stored username, such a bot
is reached once it has written. When Telegram refuses that lookup with a 400, such as "chat not
found", for an allowlisted chat with no stored username, the reply or edit
fails with Telegram's answer and what reaches that chat: a person, once they
write to this bot in a private chat, and another bot, once the owner runs
`/telegram:access bot <id> @username`. Flood control names no command. Without
a stored username, a lookup that fails on any other code, a server error
included, or gets no answer, names no command either, since no access change
fixes it; with one, the server goes on to the stored username as above. With
`TELEGRAM_ACCESS_MODE=static`, a bot added while the server runs is reached
after a restart, and each refusal and failure that names a command, here and
under [Access control](#access-control), says so.

After each message of a reply to a bot, text or file, the server compares the
chat Telegram says the message went to with the bot's ID. When the two differ,
nothing more of the reply goes, and the reply fails with the count of messages
sent and the message that went elsewhere. The chat stays a bot's for the
notices below, and the next message to it goes only after Telegram returns the
bot's ID for the username it gives, or a new message from the bot. The server
keeps this in its memory, so a restarted server, or the server of another
session on the same bot, stops at its own first message that goes elsewhere.
`react` and `edit_message` keep the numeric ID.

A reply or an edit to a bot goes as plain text, whichever listed `format`
Claude passes: an edit as Claude wrote it, and a reply as Telegram keeps a
message, cleaned and trimmed by the plugin as Telegram would (see
`telegramTrim` in `bots.ts`), so the other session reads what Telegram shows.
A receiving plugin on an older release, and other bridges, hand their session
only a message's text, caption or media, which a [rich message](#rich-messages)
or its edit lacks. A person's chat keeps the format Claude passes.

A reply with files to a bot sends the files first, every file as a document,
so up to ten go as one album; more go as albums of ten, and a single file left
over goes by itself. The text rides as the first file's caption when it is 1024
characters or fewer. Any other text, the whole text of a reply with no files
included, goes in pieces of up to 4096 characters, after the files when there
are any, whatever `textChunkLimit` and `chunkMode` say. Another copy of this
plugin joins a piece of 4000 characters or more to the next with nothing
between, and a shorter one with a line break, so the plugin cuts the text,
whenever it can, into pieces that Telegram keeps as sent and that join back
into the whole text: no piece is blank, and each but the last either holds at
least 4000 characters and is cut between two characters that are neither a
space nor a line break, never between the two UTF-16 halves of one character,
or is shorter and ends right before a line break that stands between two such
characters, leaving that line break for the join to put back. It uses as few
shorter pieces as it can, and none where longer ones carry the text, since the
receiving plugin waits only briefly after a shorter piece, so a reply with one
can reach its session as two messages, split where that line break stood. An
emoji or a flag can be cut between its parts, which the receiving plugin glues
back whole. A text no such cutting carries, such as one holding a run of
thousands of spaces, loses only spaces, line breaks and characters Telegram
would find blank: the spaces and line breaks at a cut that cannot avoid them
are left out, as Telegram would trim them, and a piece Telegram would find
blank is not sent. The receiving plugin then glues the text on either side with
nothing between after a piece of 4000 characters or more, and with one line
break after a shorter one. A text Telegram finds blank sends no text message
when the reply has files, and with none goes as one message of its first 4096
characters, as written, so Telegram refuses it. A reply with files and no text
at all sends its files alone the same way. Another copy of this plugin holds a
bot's files for the text that follows them (see [Bursts](#bursts)), so the
whole reply reaches its session as one message, however long the upload took,
within a burst's limits, but for a piece under 4000 characters, after which the
receiver waits only briefly for the next. A reply to a person or a group sends
its text first, none when its text is blank or absent, and then each file, as
before.

When the private chat that last wrote is a bot's, the [subagent
message](#subagents-and-shells), the [stuck notice](#stuck-alerts) and "Back to
normal" go to `TELEGRAM_ALERT_CHAT` instead, and nowhere when it is unset. So
does the [failure notice](#failed-turns) of a turn a bot's message started. The
[permission prompts](#permission-prompts) and the notices of what the
permission hook allowed go only to `TELEGRAM_ALERT_CHAT` in any case, and a bot
can answer no prompt. The typing indicator still goes to the bot's chat.

## Tools exposed to Claude

| Tool | Purpose |
| --- | --- |
| `reply` | Sends to a chat, and to [another bot](#other-bots) by its `@username`, as plain text. Takes a numeric `chat_id` and `text`, or in its place `text_files`, absolute paths of UTF-8 text files whose text, joined with a blank line between files, is the message, at most one of the two, up to 256 KiB in all, each refusal naming the path and the reason, and the answer naming a saved copy of the words sent (see [Messages from files](#messages-from-files)), with `reply_to` (a message ID) for native threading and `files` (a list of absolute paths, an empty list, an empty string or `null` being none, any other shape refused with nothing sent) for attachments. A reply that passes `files` may leave out both `text` and `text_files`; its files then go alone, with no text message. Images (`.jpg`/`.jpeg`/`.png`/`.webp`) go as photos with an inline preview, a `.gif`, whatever its size, as an animation, which plays in the chat where a photo of it would show its first frame, though one Telegram does not take as moving, such as a GIF of one picture, arrives as a GIF file, other files as documents, up to 50MB each, after the text, if any. A `.gif` Telegram refuses as an animation with a 400, such as in a group whose settings keep out GIFs, goes once more in its place as the other images go, with the same reply target and buttons, and the answer names it. An image over 10 MB (10,485,760 bytes, the size the [live check](#live-check) read Telegram taking as a photo while it refused the next byte) goes as a document, Telegram's content type detection off so it arrives as a file, and so does an image Telegram refuses as a photo with a 400, such as one more than 20 times as wide as high or one a group's settings keep from photos: the same file goes once more as a document in the photo's place, with the same reply target and buttons, so the reply goes on past it. A photo Telegram answers any other way is never sent again as a document. An empty file, which Telegram refuses however it is sent, is refused before anything is sent, as a file over 50MB is. To [another bot](#other-bots), the text goes as Telegram keeps it, whatever `textChunkLimit` and `chunkMode` say, and any files go first, every one as a document, a `.gif` included, with the text as the first file's caption or after the files. `format` picks `text` or `markdownv2`, and with rich messages on also `rich`, which is then the default. Any other `format`, such as `markdown` or `null`, is refused with an error naming it and the formats, and nothing is sent. Long text goes out in several messages, none of them blank unless the whole text is blank, which goes, in any format, as one plain message Telegram refuses, or as none when the reply carries files, as a reply with files and no text at all does. Each is cut between whole characters, so an emoji or a flag stays in one message unless the split limit is shorter than it; a reply to another bot can cut one between its parts, which the receiving plugin glues back whole. `buttons` puts [answer buttons](#button-presses) under the last message sent, a text part or a file: 1 to 4 rows of 1 to 4 labels, each 1 to 40 characters and distinct across the keyboard, with single spaces between words and none of `"` `<` `>` `[` `]` `;`, a broken character (a lone surrogate), control characters, or the invisible and combining characters Telegram would change. Buttons are refused in another bot's chat, in a server that does not poll the bot, and in one whose poll ended in a conflict (409) with no poll completed since. Returns the sent message IDs, and with buttons also the message that carries them. In a chat with topics, `message_thread_id`, a string of a positive whole number from the inbound tag or from `list_topics`, sends every message of the reply in that topic: each text part, each rich part and the plain messages of one Telegram refuses, and each file in whatever form it goes, a further try included, to a person or to another bot; any other value is refused with nothing sent. Without it, the first message goes as before and every later one goes where Telegram put the first, so a reply naming `reply_to` keeps all its parts in the replied message's topic, and one naming neither goes to General. The answer then adds the topic Telegram's answers name, such as `; in topic 7` (see [Topics](#topics)). With files, the answer also says what each message holds: text, a file, or a file with a text caption, as Telegram's answer for each file says, and names each file that went in another form, with its size or Telegram's refusal. A send Telegram refuses, with a 4xx or a 429 and the wait it asks for, or that never leaves, its connection refused or its host's name not found, says not sent; a `.gif` Telegram refuses as an animation with a 400 goes once more as the other images go instead, and a photo Telegram refuses with a 400 goes as a document instead, as above. One Telegram answers with a 5xx, or never answers, says delivery unknown, in a result that is no error, since Telegram may still deliver it, even minutes later, and the plugin never sends it again itself. In a server that polls the bot, the result reads `delivery unknown: Telegram has left this bot's sends unanswered since <time>; do not send it again yet: once Telegram answers a write again, one event names this send and says what to do`, and once Telegram answers again, [that event](#after-telegram-leaves-sends-unanswered) names it, and Claude sends again what still matters, marked as a possible repeat. In a server that does not poll the bot, such as one under `claude -p`, the result says, as before, that Claude sends it again only if the recipient says it did not arrive. A reply of several parts that stops names the parts sent with their IDs, the part it stopped at and the parts never tried; when the part whose outcome is unknown carries the buttons, they are kept, and a press on them counts once the message arrives. |
| `react` | Adds an emoji reaction to a message by ID, from Telegram's fixed set of reaction emoji (👍 👎 ❤ 🔥 👀 and others). |
| `download_attachment` | Downloads an attachment by the `attachment_file_id` on its message to the inbox and returns the local path. Telegram serves bot downloads up to 20MB. It tries again as a file lookup does, answers within 90 s, past which it fails with an error asking for the same call again, joins a call already fetching that file, and returns the kept path while the file is still in the inbox. |
| `edit_message` | Edits a message the bot sent, for progress updates such as "working…" turning into the result. It takes no topic: an edit lands where its message is. Takes `text` or `text_files`, which reads the new text from files as `reply` does, at most one of the two, each refusal naming the path and the reason, and the answer naming a saved copy of the words sent (see [Messages from files](#messages-from-files)), `buttons`, or both, and the same `format` as `reply`: any other is refused and nothing is edited, an edit of the buttons alone included. With `text`, the edit carries `buttons` in the same call, so a text edit without `buttons` leaves the message without buttons, a shown choice included. With `buttons` alone only the buttons change, under a file too, and an empty list removes them, which works from any server. Text on a file whose caption holds a reply's text, as the first file of a reply to another bot can, edits that caption, 1 to 1024 characters once trimmed as Telegram trims it; text on a file with no text is refused, and nothing is edited. The server knows what each message holds from the reply that sent it: from its own memory of the last thousand it sent, and past that, after a restart or for a message another session sent, from the [call record](#the-call-record) of every server on the state directory, for as long as that record keeps the reply's line; a message neither holds is edited as before. An edit Telegram answers with "message is not modified" counts as done. An edit Telegram refuses says not edited, and one whose outcome is unknown says so in a result that is no error: in a server that polls the bot, `edit outcome unknown: Telegram has left this bot's sends unanswered since <time>; do not send it again yet: once Telegram answers a write again, one event names this send and says what to do`, and [that event](#after-telegram-leaves-sends-unanswered) then names it under Edits, to repeat as it stands; in a server that does not poll the bot, as before, that repeating the same edit is safe. Repeating it is safe either way: an edit that repeats the message's text, or sets no text, with the buttons the message already carries, unpressed, keeps their keyboard, so either copy carries the same buttons. An edit to other text gets a new keyboard, the same labels included, so a press made under the old text gets the closed notice. An edit stays one message, so longer text goes in a new reply, and an edit sends no notification, so a finished task gets a new reply too. |
| `list_topics` | Read only. Takes the `chat_id` of an allowlisted chat, refused otherwise as `reply` refuses one, and lists the topics the [record of topics](#topics) holds for it: first a line saying that a message sent with no `message_thread_id` goes to General, then, newest first, each topic's `message_thread_id`, its name, marked when only its name at creation is known, when it was last seen and whether it is closed. It reads the record's file, so it works in a server that does not poll the bot too. |
| `owner_words_due` | Read only, for the plugin's own hooks module: which of the owner's messages a turn that ended took in mid-turn, and the keys alone of every message of his handed in that turn. It changes nothing and tells only what the session already read. See [While Claude works](#while-claude-works). |

### Messages from files

`reply` and `edit_message` take `text_files` in place of `text`: a list of
absolute paths of UTF-8 text files, such as Markdown a session already wrote.
Their text is the message itself, never an attached document, so a session
sends a body it has on disk without typing it out again in the call, once for
every chat it goes to. A copy already in one file is a list of that one file;
for copies that differ, a session writes each section once as its own file
and lists, for each chat, the sections that chat gets.

A message's own words, which its tag names as `text_path` (see [Text as a
file](#text-as-a-file)), lie in the inbox, so `text_files` takes that file as it
stands.

Every CRLF in a file is read as LF, a byte-order mark at the start is dropped,
line breaks at both ends of each file are dropped, and the files are joined in
the order given with one blank line between them. One file thus sends exactly
what the same text typed in `text` without line breaks at its ends sends. The
joined text is one Markdown text, as typed text is, so a list that ends one
file and a list of the same kind that starts the next become one list. From
there it takes the path typed text takes: the format, splitting by
`textChunkLimit` and `chunkMode`, rich parts and their plain fallback, a reply
to another bot, buttons, the answer, and for `edit_message` the caption edit
and the one-message limit.

A call passes at most one of `text` and `text_files`, an argument counting as
passed when it is present at all, so an empty `text` beside `text_files` is
both; `edit_message` may pass neither when it passes `buttons`, and `reply`
when it passes files, an empty `files` list, an empty string or `null` counting
as none. `text_files` must be a non-empty list of path strings and `text` a
string. Each path must be absolute; its real path is resolved, and one that
does not resolve is refused; the rule `files` applies is applied to that real
path, so the channel's state directory is refused outside its inbox, a link
into it included, with "refusing to send channel state"; that very path is
opened once, read-only, not following a link at its last step and not waiting
on a pipe; it must be a regular file, so a directory, a pipe or a device is
refused; all the call's files together hold at most 256 KiB as read, a file
that reports no size included; the bytes must be UTF-8 with no NUL byte; and a
file with nothing Telegram keeps as text, an empty one included, is refused,
such as one of only spaces, tabs, line breaks, control characters, no-break
spaces or zero-width characters (see `telegramTrim` in `bots.ts`). Each refusal
names the path and the reason, never the file's content,
and nothing is sent or edited, no buttons are reserved, and no file stays open.
256 KiB is about five times the largest real report so far, and no more than
one typed call can carry: a session's response stops at 128K output tokens.

The server log gets one line for each call that puts out a message, or may
have, naming each file, its size and its sha256, and the path of the call's
saved copy, never the text, so the log shows which files made the text even
after one is overwritten. A call that puts out nothing, such as one whose
first message or whose edit Telegram refuses, gets no line.

#### The saved copy of the words sent

A session's transcript, and a permission prompt for the call, show only the
paths. So for each message a call through `text_files` puts out, the server
keeps the exact text it gave Telegram in a copy of its own, and the answer,
which lists the message ids as typed text's does, ends with the copy's path:

```
sent 2 parts (ids: 57, 58); the words sent are saved in /Users/me/.claude/channels/telegram/logs/text-20261110T091500123Z-1234-3.jsonl
```

The copy is `logs/text-<time>-<pid>-<n>.jsonl` in the state directory: the
UTC time the call began, the server's pid and the call's number in that
server, so no two calls share a file. It holds one JSON line for each message
Telegram accepted, with the time, pid and version every log line carries, the
tool, the chat, the message id, the Telegram method, and the text exactly as
that call carried it, under the payload's own name: `text`, with `parse_mode`
when one is set, `markdown` for a rich message, or `caption` for a caption.
The chat is the one Telegram's answer names, where it names one, so a message
that went to another chat than the one asked for is saved under the chat it
went to.

```
{"at":"2026-11-10T09:15:00.456Z","pid":1234,"version":"0.0.7-axeg0.42","tool":"reply","chat":"<chat>","method":"sendRichMessage","message_id":57,"markdown":"## Weekly digest\n\n..."}
```

A rich part Telegram refuses and the plugin sends plain leaves the lines of
the plain messages that went. A message Telegram refused leaves no line, since
nothing went. A send or edit whose outcome is unknown leaves its text with
`"delivery":"unknown"`, a send's line with no message id, since Telegram gave
none. A file sent through `files` carries no text
and leaves no line, and a call that puts out no message leaves no file. A
reply that stops part way, and a result whose delivery is unknown, name the
copy too.

A copy holds the words as sent, nothing masked, which the server log never
holds and the call record holds only as each message's opening words, masked
as the server log masks, so like them it is 0600 in the owner-only `logs/`
folder. `text_files` and `files` both refuse it, since it lies in the state
directory outside the inbox. A copy untouched for a week goes with the
turn-end hook's sweep of `logs/`, and the server keeps all copies at 64 MiB
together: when a call writes its first line, the server deletes the oldest
other copies until the rest fit. A copy that cannot be written never stops the
message: the answer says the words were not saved and why, in place of the
path, and when some of a call's lines could not be written, the answer keeps
the path and says that not all of the words were saved, and why; either way
the server log gets a line saying that not all of the words sent were saved
in the copy, and why. Typed `text` makes no copy, since its words already
sit in the transcript, and its answer stays as it was.

## Messages Claude receives

Texts, photos, files, voice and audio, videos, video notes, stickers and rich
messages reach Claude as a `<channel source="plugin:telegram:telegram" chat_id="…" message_id="…" user="…" user_id="…" ts="…">`
tag around the message's text or caption, a rich message's read as Markdown
whether or not rich messages are on, with further attributes for what the
message carries. A message of any other kind reaches Claude by name, so nothing
the server admits is dropped, apart from a group picked after `/group`, which
the server answers itself (see [ACCESS.md](./ACCESS.md#groups)). A message
whose content holds words, typed, spoken or in a caption, also carries
`text_path`, a file holding exactly the text inside the tag (see [Text as a
file](#text-as-a-file)). In a group with topics, or a private chat with topics,
a message in a topic also carries `message_thread_id`, the topic's number, and
`topic_name` when the [record of topics](#topics) knows the name; a message in
General carries neither.

### Rich messages and other kinds

A rich message, sent or forwarded, such as a reply from another bot with rich
messages on, arrives as the Markdown that renders its blocks, with
`rich="true"`. Its files are numbered in the text, `(file 1: document plan.pdf)`,
and carried on the tag as a burst's files are, for `download_attachment`;
nothing downloads on arrival.

A message the server cannot show, such as a poll, a location, a contact, a
checklist, a story or a service message such as a pin, arrives as its caption,
if any, and `(unsupported message: <kind>)`, with `unsupported="<kind>"`, the
kind as the Bot API's Message type names it, or `unknown` for a message that
holds no content field the Bot API names, such as a screenshot notice. Each
goes alone. A rich message never answers a permission prompt, and a message the
server cannot show answers one only through its caption, as a photo's caption
does.

A pin or a background change made for both sides, and an auto-delete change,
that someone the bot admits makes in their private chat with it arrives as such
a notice, and so do joins, leaves and pins in a group that takes every member's
message, while a pin or a background change made for oneself alone never
reaches the bot, so nothing reaches Claude. A message the bot itself sent, such
as Telegram's notice of a pin it made, never reaches Claude and never gets a
pairing code.

A topic's creation, rename, close and reopen arrive as such notices too, in a
group that takes every message and in a private chat, each carrying its topic's
`message_thread_id`, a creation or a rename with the name it holds as
`topic_name`, while a group that needs a mention drops them, as it drops a pin.
Either way, in every allowlisted chat they teach the [record of
topics](#topics) its names.

### Text as a file

A text, a caption, a rich message's Markdown, a voice transcript, a late
transcript included, and an edit's
new text, alone or joined in a burst, reach Claude inline as before, and the
tag also names `text_path`: a file in `inbox/texts/` in the state directory
holding exactly the text inside the tag, as UTF-8. For a burst that is the
joined text, a long paste Telegram split included; for a voice note its caption
and `[transcript]` words; and wherever a sender's text imitated a channel tag,
the lookalike `‹` in place of `<` (see [While Claude works](#while-claude-works)).
So a session keeps the words, hands them to a script or a subagent, or sends
them on with `text_files`, which takes a file in the inbox, by that path instead
of typing them out again. A message with no words, such as a photo, sticker or
voice note with neither caption nor transcript, a reaction or a button press,
gets no file. A rich message gets one whenever its reading holds anything, its
numbered file lines included.

Each file is created before its message goes to Claude, never over an existing
one, and never changed after: it is named `<time>-<pid>-<n>.txt`, the time in
epoch milliseconds, the server's pid and the file's number in that server, so
an edit, which arrives as its own message, and a message replayed after a
restart each get a new file. The folder is owner-only (0700) and each file
0600, so only the account that runs Claude Code, and what that account runs,
such as the session's tools, subagents and hooks, reads them. A file untouched
for a week goes at the next turn end after that, with the turn-end hook's
sweep, as the log files do, so it stays longer while no turn ends; the server
counts the disk the files take, and at its first text after a start and
whenever its count passes 64 MiB, it deletes the oldest others down to 48 MiB,
so together they take about 64 MiB of disk at most; where the plugin's hooks do
not run, that alone removes them; the rest of the inbox keeps no expiry, as
before. A file that cannot be written never stops the message: it reaches
Claude without `text_path`, and the [server log](#server-log) says why, once
for each run of failures. Each tag with a file is longer by its path, about 80
characters. The plugin never reads these files back: the [record of
arrivals](#record-of-arrivals) keeps what came in for a restart, and the
owner's words for his copy stay in the server's memory.

### Photos and files

Photos download on arrival to the inbox, `inbox/` in the state directory, and
`image_path` on the tag gives Claude the file to `Read`. The saved photo's path
goes into the [record of arrivals](#record-of-arrivals) as soon as its download
ends, so a photo saved before a crash or a restart cut it off is not downloaded
again by the next server. A photo's download, like a voice message's, runs beside the server's handling of other updates,
is tried again after a passing failure, and goes on at 300 seconds from the
photo's arrival whatever its state, its photo following in a late event when
it comes (see [Voice messages](#voice-messages)), and the reason a download
failed goes into the [record of arrivals](#record-of-arrivals). Telegram compresses
photos; to pass the original, send it as a file (long-press → Send as File).
A document, video, video note or sticker, a voice note or audio file that
goes untranscribed, and a photo that fails to download, arrives with
`attachment_file_id` and `attachment_kind`, plus `attachment_name`,
`attachment_mime` and `attachment_size` when Telegram gives them, and Claude
fetches it with `download_attachment`. A photo or recording still being tried
at 300 seconds arrives with `attachment_kind`, `retrying_ids` and
`retrying_until` and no `attachment_file_id`, and gets it back only in its
give-up late event.

### Voice messages

With `TELEGRAM_STT_OPENAI_KEY` set, voice notes, audio files and video notes
reach Claude as text. The server downloads the recording to the inbox, sends it
to OpenAI's `/v1/audio/transcriptions`, and delivers the transcript as the
message, marked `[transcript]` after any caption, with `transcribed_by` and
`audio_path` on the tag. The transcript, the model that made it and the
recording's path go into the [record of arrivals](#record-of-arrivals) as soon
as transcription ends, before the transcript goes on to Claude. So the words
stay on disk when the session hangs or restarts before taking them in, and a
note whose transcript had been made when a crash or a restart cut it off
reaches Claude from the next server with them, with no second download or
transcription, even if speech to text was turned off meanwhile.
`TELEGRAM_STT_LANGUAGES` keeps a short clip from being heard as a language
outside the ones you speak.

A message's file work, a photo's download or a recording's download and
transcription, runs beside the server's handling of other updates, so other
chats, reactions and button presses never wait for it. A sender's own messages
and edits still reach Claude in the order they were sent: a text sent after a
slow voice note waits for it, within its topic in a chat with topics, while the
sender's text in another topic of the chat passes it. A button press and a typed permission answer
(`yes <code>`) pass a waiting note, so a choice or a prompt never stalls behind
it, and in a group another member's message passes it too. Two notes from one
sender download side by side, so the text after them waits for the slower one.

Each step of the file work, the lookup (`getFile`), the download and the
transcription, is tried again after a passing failure: an answer of 500 or
above, a 429, a connection that fails or an answer that is not JSON, or a try
with no answer for 300 seconds. A download is cut only when it receives nothing
for 300 seconds, so a large file on a slow link still finishes. The pause
before the next try starts at 2 seconds and doubles up to 60 seconds, unless
the answer names its wait (Telegram's `retry_after`, or a `Retry-After` header
from the file host or OpenAI), which is waited exactly. A failed download is
tried again with the same link, and a failed transcription from the saved
recording. Any other answer ends the work at once, as before: a 400, 401, 403,
404 or 413, a file over 20 MB, no transcribable container, an empty transcript,
and a 429 from OpenAI that refuses for billing, spend or quota (its
`error.type` `insufficient_quota`, or one of its billing codes), which no retry
restores. The rule reads codes and machine fields only, never the wording. A
transcription whose answer was lost after its upload may be billed again by its
retry. Each failed try writes a line to the [server log](#server-log) naming
the message, the step, the try's number, the cause and the next pause, and the
record of arrivals counts each step's tries.

At 300 seconds from the message's arrival, or from its replay after a restart,
the message goes on whatever its file work's state, so a sender's later
messages never wait longer than that. Work done by then reaches Claude as
before: the transcript or the photo, or, after a lasting failure, the message
as an attachment Claude can download, with `transcript_error` naming the step
and the cause, such as `download HTTP 404`, and with `audio_path` when the
recording was saved. A message whose file is still being tried goes on without
its transcript or photo and without `attachment_file_id`, so there is nothing
to fetch by hand: it carries `attachment_kind`, `retrying_ids`, the messages
still being tried, comma-separated, and `retrying_until`, the end of their hour
in UTC; a recording also carries `transcript_error` with the latest failed
try's reason, or the step still running, such as `getFile still running after
300 s`. In a slow spell a text sent after a slow note waits for it up to those
300 seconds, where it once followed the note's first failure.

The work runs on for up to an hour from the arrival; once it ends, one more
event follows for each message listed, under its own `message_id`, marked
`late="true"`:

```
<channel source="plugin:telegram:telegram" chat_id="1" message_id="10" user="owner" user_id="1" ts="2026-10-11T12:00:00.000Z" late="true" transcribed_by="gpt-transcribe" audio_path="..." attachment_kind="voice" text_path="...">
[transcript] deploy to prod
</channel>
```

It holds the transcript, with `transcribed_by`, `audio_path` and `text_path`,
or the photo in `image_path`; or, when the work gave up, after a lasting
failure or at the hour's end, the plugin's label alone, such as `(voice
message)`, with `attachment_file_id` back, and for a recording a
`transcript_error` naming the last cause, the number of tries and that the
server gave up, so Claude can fetch the file with `download_attachment` or ask
the sender. A late event carries no caption: the caption, and any edit of it,
already reached Claude. It carries the message's reply context,
`forwarded_from` and `via_bot`, goes alone after any burst waiting in the
chat, never before the message's own first event, and never waits behind the
sender's newer messages. It passes the same read-only access check as an edit,
since access can change within the hour: a sender no longer let in gets none.
A restart in the hour loses nothing the [record of
arrivals](#record-of-arrivals) keeps: the next server sends what the last one
made, runs the work again until the hour's end, or, once the hour has passed,
sends the give-up at once.

### Bursts

Texts, photos and documents one sender sends in quick succession, in one topic, reach Claude
as one message, so Claude answers the burst once rather than its first message
alone. Texts join with line breaks, a long paste that Telegram split into pieces
joins back whole, and photos and documents join their album or the text sent
with them. The joined message carries the last message's ID, every ID in
`message_ids`, the first reply context and, when it holds words, `text_path`,
the file of its joined text. Its first photo is in `image_path`,
and with several photos, every photo is in `image_paths`, comma-separated. Its
`attachment_*` attributes are its first file's, and with several files, every
file's `attachment_file_id` is in `attachment_file_ids` and every file's name in
`attachment_names`, both comma-separated in message order, with an empty name
where Telegram gives none and `_` for a comma in a name. It also carries every
message's `retrying_ids` and the latest `retrying_until`; a photo still being
tried has no `attachment_*` attributes there, and `retrying_ids` names it.

A batch goes out a moment after its last message, at once when it reaches its
message limit, and a few seconds after its first message at the latest. A
photo or document from another bot waits 3 seconds, for the text another copy
of this plugin sends right after a reply's files (see [Other bots](#other-bots)).
A message that would take it past its size limit starts a new batch. Any other
message (a voice note, audio file, video, video note, sticker, a rich message, a
message the server cannot show, a forward, a message sent through an inline
bot, or a person's text starting with `/`) sends the waiting batch first and
then goes alone; the photos and documents of one forwarded album, from one
origin, join as one forward, a forward joins nothing else, and nothing else
joins a forwarded album, so a message sent while its photos download arrives
after it as its own; a bot's text starting with `/` joins like any text. A
message from another sender
in the chat, or one replying to a different message than an earlier reply in
the batch, or, when the message it replies to is in another chat whose messages
Telegram gives no id (a private chat or a basic group), quoting different words,
sends the waiting batch first and starts its own, and so does a message in
another topic of the chat, so a burst never joins two topics.

### Replies and quotes

A message that replies to another carries what it replies to on the tag:
`reply_to_message_id`, `reply_to_user` (`this bot` for the bot's own messages),
`reply_to_text` on one line and shortened to 300 characters, `reply_to_kind`
for a photo, voice note or other media, and `reply_quote` for the part the
sender highlighted. A reply to a rich message carries the text of its blocks,
captions and credits included, in the order Telegram reads them. A quote from a
rich message carries the words highlighted too, on one line, a quote across
several paragraphs with a space between them, a custom emoji as its emoji and a
formula as its source.

### Edits

When you edit a message you sent, its new text or caption reaches Claude as a
message of its own. The tag carries the message's own `message_id` and
`edited="true"`, and its `ts` is the time of the edit:

```
<channel source="plugin:telegram:telegram" chat_id="1" message_id="10" edited="true" user="owner" user_id="1" ts="2026-10-11T12:05:00.000Z">
deploy to prod
</channel>
```

A caption edit also carries `attachment_kind` (`photo`, `document` and the
other captioned kinds) and no file to fetch, since the file came with the
message. An edited reply carries what it replies to, and an edit in a topic its
`message_thread_id` and `topic_name`, as a new message does.

An edit passes the same access check as a new message from the same sender in
the same chat, read-only: it never starts pairing or writes `access.json`, and
it never answers a permission prompt. It goes alone, after any burst still
waiting in the chat and after any message of the sender's still being
prepared, such as a voice note in transcription, so the chat keeps its order.
That holds up to a message's 300-second mark: past it, an edit of a note still
being tried goes before the note's late event, which carries `late="true"`
where the edit carries `edited="true"`.
Telegram also reports changes that are not someone correcting text, such as a live location moving or a
formatting change, so an edit without text, a caption or rich content sends
nothing, and so does one whose text is what Claude last got for that message.
An edit of a rich message carries its new reading and `rich="true"`. The server
remembers that text for the last 1000 messages since it started; an edit of a
message outside that memory always goes through.

### Reactions

When you add a reaction to a message the bot sent, it reaches Claude at once as
an event of its own, never as text you typed. When it reaches a working
session from the owner, it also comes back once when the turn ends, inside the
owner's own-words prompt (see [While Claude works](#while-claude-works)),
still marked as a reaction and without the quoted opening words. A reaction carries no topic, since Telegram's reaction update names none. The tag carries the emoji as
`reaction` and the reacted message's `message_id`, its `ts` is the time of the
reaction, and the content names the message and quotes its opening words:

```
<channel source="plugin:telegram:telegram" chat_id="1" message_id="10" reaction="👍" user="owner" user_id="1" ts="2026-10-11T12:06:00.000Z">
👍 on message 10: "Deploy finished. Merge?"
</channel>
```

A file the bot sent is named by its kind and name, such as `(photo: chart.png)`,
`(animation: demo.gif)` or `(document: notes.txt)`.

Only standard emoji you add count: switching 👍 to 👎 sends 👎, adding ❤ beside
👍 sends ❤, and taking a reaction away sends nothing. Custom-emoji and paid
reactions send nothing. Reactions count in private chats only, from senders on
the allowlist, read-only: anyone else's reaction is dropped with no answer and
no pairing code, and Telegram sends no reactions set by bots.

A reaction on one of your own messages sends nothing, for the last 1000 that
reached Claude since the server started and for every one the
[record of arrivals](#record-of-arrivals) held when it started. The opening
words come from the [call record](#the-call-record), where every server on the
state directory writes the opening of each message it sends with `reply` and
of each text or caption `edit_message` writes, and a reaction quotes the
newest, on a message sent before a restart or by another session too, for as
long as that record keeps a line of it; the server also remembers the last
1000 it sent itself, as before. A reaction on a message none of these holds,
such as one of the plugin's own notices or one older than the call record,
names it by its number alone.

A reaction is kept in the [record of arrivals](#record-of-arrivals) before
Telegram counts it delivered, so one a crash, a restart or a shutdown cut off
reaches the next session, quoting the message's opening words as above. A
reaction the server gets while it shuts down waits for that next session
instead of reaching Claude at once.

### Button presses

When you press a button Claude put under a message with `reply` or
`edit_message`, the press reaches Claude at once, as an event of its own, never
as text you typed, and once more when the turn ends if it reached a working
session from the owner (see [While Claude works](#while-claude-works)), still
marked as a press and without the quoted opening words. A press under a message in a topic carries its `message_thread_id` and `topic_name`, as a message there does. The tag carries the button's label as `button` and the
message's `message_id`, its `ts` is the time the server got the press, and the
content names the message and quotes its opening words:

```
<channel source="plugin:telegram:telegram" chat_id="1" message_id="10" button="Yes" user="owner" user_id="1" ts="2026-10-21T12:07:00.000Z">
Pressed "Yes" on message 10: "Deploy finished. Merge?"
</channel>
```

The buttons then become one disabled button showing the choice, which does
nothing when tapped, and the message's text, rich content or file stays as it
was. In a group, the first press answers for everyone. A press counts from a
sender the chat admits as it would admit a new message, with no mention needed,
never under `dmPolicy` `disabled` and never from a bot, read-only: it never
starts pairing, writes `access.json`, answers a permission prompt or joins a
burst. It goes alone, after any burst waiting in the chat. A second press, a
press on buttons an edit replaced or removed, and a press on a button written
into a rich message's body deliver nothing, and the presser sees a short notice.

Every server on the state directory, polling or not, shares one record of the
buttons it set, `buttons.json`, and changes it under a lock on `buttons.lock`.
So a press made while a server polls reaches Claude, on a message sent before a
restart or a plugin reload too. The record holds 1000 entries; a press on
buttons older than that gets a notice that the question is closed. A Telegram
call that sets, removes or swaps buttons gives up after 10 seconds, and a tool
call that gave up says its outcome is unknown, in a result that is no error,
as `edit_message`'s row says. Repeated as it was, the edit works
whichever copy lands; with other text or other buttons, a first copy that lands
late shows buttons that answer a press with the closed notice. An edit that never lands leaves the old buttons
on the message, and a press on them gets that notice until a later edit of the
message lands. A press is kept in the [record of arrivals](#record-of-arrivals), then taken in
`buttons.json`, then handed to Claude, all before the next poll confirms it to
Telegram. A press a crash or a restart cut off reaches the next session with
its label, though its buttons may already show the choice, unless its buttons
cannot be recorded as that session starts: then it is not handed on, its
buttons stay live, and the notice to press again is sent, which Telegram may
refuse for an old press. It is never answered with the closed notice: when the
polling server starts, it takes that press's buttons, if they are still open,
before its first poll, waiting for the lock as a live press does, so a later
press on them gets the closed notice. After a rare crash such a press can
arrive twice, as a message can. A press's answer and the swap to the disabled
button run beside the update loop, so a call Telegram never answers holds up no other
message. A press waiting for the lock holds back that server's other inbound
messages for up to 10 seconds per Telegram call made under it. When Telegram answers the swap to the disabled
button with a 429, the buttons stay live until the next press on them, which
delivers nothing and shows the first choice, or until the polling server next
starts. Telegram's Bot API server keeps an unread press for 150 seconds, so a
press made while no server polls for longer is lost and its buttons stay live.
A press that arrives while the server shuts down gets a notice to press again.

A reply whose message with buttons ended with its outcome unknown keeps its
buttons in the record, as above, so a press on that message counts whenever it
arrives, one held during an outage included. In a server that polls the bot,
the [event after the outage](#after-telegram-leaves-sends-unanswered) names it
under Cards: if no press has come, Claude sends it again without buttons,
marked as a possible repeat, and asks for the answer in words or on the earlier
copy's buttons, or, if it went stale, sends a short note that it replaces any
earlier copy, so no second live keyboard is made; if its reader says the
earlier copy never came, Claude sends it again with buttons, as before.
`buttons.json` is written as before, so an older release sharing it reads it
as before.

### After Telegram leaves sends unanswered

Telegram can stop answering one bot for minutes to an hour while every other
bot works, its sends answered with a 5xx or not at all, so a reply whose
outcome is unknown may still have landed. The server that polls the bot keeps
a record of the session's own `reply` and `edit_message` calls whose outcome is
unknown, its subagents' included, opened by the first and joined by each one
after it. It closes once Telegram answers a write that began after the last of
them ended: a send, an edit, a typing call, a reaction, a press's answer or the
probe below, answered, or refused with a 4xx. Polls and reads (`getUpdates`,
`getMe`, `getFile`, `getChat`, `getChatMember`) never open, hold or close it,
since polls have come back while sends still failed. A reply still waiting at
the close holds nothing; if it then ends unknown, it opens a new record. The
plugin's own messages, such as the subagents message and the notices, are
never named.

At the close, one event reaches Claude, its tag carrying `event`, `since` and
`until`:

```
<channel source="plugin:telegram:telegram" event="telegram_stall" since="2026-11-16T15:23:27.000Z" until="2026-11-16T15:29:40.120Z">
Telegram left these sends of this bot unanswered from 2026-11-16T15:23:27.000Z and answered a write begun after them at 2026-11-16T15:29:40.120Z. Telegram says it keeps a bot's updates up to 24 hours and gives no sign when a message it held will come, so messages sent to this bot in the 24 hours before this note may still arrive, each with its own send time; 2026-11-16T15:29:40.120Z is when Telegram answered this bot's writes again, not when messages to it stopped waiting.
To people, delivery unknown: chat 1, began 2026-11-16T15:23:27.000Z, "The bot stopped receiving messages at 15:15". Send again what still matters, its first line saying it may repeat an earlier message; for what went stale, send a short note that it replaces any earlier copy.
</channel>
```

Further lines name sends to another bot (`To bots`, with the `@username` the
reply went to: ask that bot whether it arrived, and send it again only if it
says no), replies whose message with buttons may have landed (`Cards`, see
[Button presses](#button-presses)) and edits (`Edits`, by chat and message, to
repeat as they stand); a line shows only when it names something. Each reply's
entry gives the chat as the call passed it, in a topic the topic, `topic 7`, that
the call named or, naming none, that Telegram put an earlier message of the call
in, when the call began and its opening
words, or, for a reply with files and no words, its files, each named as the
plugin names a file it sends, such as `(document: report.pdf)`, a `text_files`
call's saved copy, whose words a repeat sends, and for a reply of several parts
the part it stopped at and the parts never tried; an edit's entry gives the
chat as the call passed it, the message and when the call began.

Only the plugin sets the `event` attribute, which no sender can set, so a
message whose text reads like the event arrives as an ordinary message, without
it. The event has no line in the [record of arrivals](#record-of-arrivals) and
is not sent again after a restart, which loses an open record. While a record
is open, or the subagents message's first send waits for Telegram to answer
again (see [Subagents and shells](#subagents-and-shells)), the server calls
`setMyCommands` with the commands it sets when polling starts, a write that
shows no one anything, a minute after the record opened or that send began to
wait, and a minute after each such probe settles, so a session that writes
nothing still gets its event. A probe is no proof that sends land: a send that
fails after it opens a new record. A server that does not poll the bot keeps no
record, runs no probe and sends no event.

### While Claude works

A message of the owner's own words that reaches Claude while it works is
labelled by Claude Code as not from the user. When that turn ends, the plugin
sends it again once, through Claude Code's documented way for a plugin to send
the user's own words, in a `<telegram_owner_message>` tag with the same
`chat_id`, `message_id` and `ts`, the `message_thread_id` of a message sent in a topic,
never its `topic_name`, which anyone allowed to name the topic writes, and `edited`, `late`, `reaction`, `button`
or `transcribed_by` where the message had one: his text, caption, voice note's
transcript, rich message, edit, press and reaction. His voice note's late
transcript comes back as his when the server that polled the note sends it,
never from a server that resumed it after a restart. A voice transcript keeps
`transcribed_by` and its `[transcript]` marker, so it still reads as heard, not
typed. A burst comes back as one copy of his words alone, with its
`message_ids`, never a placeholder, a long paste Telegram split joined back
whole. Each copy ends with one line from the plugin saying it repeats messages
already delivered while Claude worked, that one already carried out or answered
in full is not repeated, while a reply that only declined it because of Claude
Code's label does not count as an answer, and that a copy a newer message of
the owner's changes or cancels is not carried out, that newer message counting
as his only from its own copy or from a turn it started, so a session that took
this release in a running conversation, which may not read the plugin's changed
instructions, still gets that rule with each copy.

The owner is the user `TELEGRAM_ALERT_CHAT` names; with it unset or naming a
group, nothing comes back. Anyone else's message, a forward, a message an
inline bot wrote, a message sent for a chat, a quote, the opening words a press
or reaction quotes, a file's contents, an audio file's or video note's
transcript, a placeholder such as `(photo)`, and a message, edit, reaction or
press replayed after a restart never come back. Only the server that polls the bot sends it, so
another session on the machine gets none.

It needs Claude Code's mods, on by default from 2.1.287 in the terminal: the
plugin's hooks module ([hooks/owner-words.ts](./hooks/owner-words.ts)) asks the
server through `owner_words_due` at each turn's end, and the server reads the
session transcript's record of each message Claude Code folded into the turn.
Where an organization turns users' mods off, a session starts with
`--safe-mode`, or Claude Code unloads installed mods after their worker
crashed, nothing comes back and everything else works as before; an
organization's own policy that refuses plugins with a hooks module keeps out
this plugin as a whole. Claude Code delivers it with no label, though some of
its own checks, such as auto mode's, may still count it as the plugin's. After
an interrupt (Esc), it waits until someone types at the session's prompt. A
copy still due when the server restarts is lost.

A forwarded message carries `forwarded_from`, its origin's name and kind, and a
message sent through an inline bot carries `via_bot`, that bot's username; each
goes alone, and a message sent while a forwarded album's photos download
arrives after it as its own. The copy's tag name and `channel` after `<` or `</`, in any case, reach
Claude with lookalike brackets in any Telegram message, edit, reaction or
press, and in a copy's words, so no text can imitate a message of the owner's.
When a Claude Code release changes how the transcript records a message folded
mid-turn, copies stop, and, where Claude Code keeps the message's text in that
record, the reason goes to the [server's log](#server-log) and to
`failure-run.json`.

### Topics

In a group with topics, or a private chat with topics (Bot API 9.3), every
message belongs to a topic, which Telegram numbers by `message_thread_id`;
General has no number. A message in a topic carries `message_thread_id` on its
tag, and `topic_name` when the record below knows the name, cleaned onto one
line as `reply_to_text` is, so Claude answers in the topic by passing the
number back to `reply`, every message of the reply going there (see [Tools
exposed to Claude](#tools-exposed-to-claude)). Bursts and a sender's order hold
within a topic, and typing, the stuck notice and the failed-turn notice go to
the topic their turn came from. A notice, or its back to normal, that Telegram
refuses there with a 400, such as in a topic closed or deleted since the turn,
goes once more, the same words, to the chat with no topic; its next notice
tries the topic first again. The subagents message, the idle alert,
permission prompts and every other message meant for the session as a whole go
to the chat with no topic, which is General in a group with topics.

Telegram has no call that lists a chat's topics, so the server that polls the
bot keeps the names it sees in `topics.json` in the state directory: for each
allowlisted chat, each topic's number, its name and where the name came from,
when the topic was last seen and whether it is closed, at most 1000 topics a
chat, the least recently seen dropped first. It learns from a topic's creation,
rename, close and reopen, which reach every bot whatever its privacy mode, in
every allowlisted chat, a group that needs a mention included, and from a
delivered message that replies to its topic's creation message, whose name, the
one the topic was created with, fills the record only while it holds none, so
it never undoes a rename. Each change carries its notice's own date, so an older
notice, such as one the replay at start hands in again, changes nothing. Each
write takes `topics.lock` and goes through a temporary file named by the
server's pid, so two servers during a reload never undo each other's change. A
write that fails leaves a line in the [server log](#server-log) and holds back
no message, and a file that holds no record is moved aside, with a line there,
and the record starts empty. The record cannot know a topic nothing has come from since it
began, a rename made before it began, or a deleted topic, since Telegram sends
no notice of a deletion. `list_topics` reads it, in any server on the state
directory.

## What the chat shows

### Typing

Telegram shows "typing…" while Claude's turn runs: from an inbound message, and
for a turn something else started (the terminal, a finished subagent, a
scheduled task, the owner's own-words copy) in the private chat that last wrote
to the bot, before or after a restart. Telegram drops the indicator after a few
seconds or when the bot sends, so the server re-sends it while the turn runs.
In a chat with topics it types in the topic the message came from, each topic
on its own, and a turn something else started types in the topic the private
chat last wrote from.
The server that polls the bot keeps that chat, the topic it last wrote from,
whether it is another bot's and which bot it wrote to, in `last-chat.json` in
the state directory. A new server
starts with it once Telegram names the bot as the same one and while
`access.json` still lets that chat in, so a scheduled task's turn after a
restart types there, in that topic, before anyone writes; a server in a
session that did not load the channel types nowhere for such a turn. The first
server after an update from a release that kept no chat waits for a private
chat to write, as before, and one that kept no topic types in the chat with no
topic. If Telegram refuses a kept person's chat, as it does once they have
blocked the bot or when it no longer knows the chat, while it is still the chat
served and before it writes again, the server stops typing there, in every
topic, and removes the file, so the next restart starts with no chat.

The plugin's hooks mark the session busy at the start and the end of each of
Claude's tool calls but `owner_words_due` and on each prompt ([hooks/busy.ts](./hooks/busy.ts)), and
record the turn's end on `Stop`,
`StopFailure` and `SessionEnd` ([hooks/turn-end.ts](./hooks/turn-end.ts)), under
`turns/` in the state directory, and, for the [failure notice](#failed-turns)
and the [stuck alerts](#stuck-alerts)' back to normal, whether it ended on an
error, under `outcomes/`. For that back to normal, one more hook
([hooks/answer.ts](./hooks/answer.ts)) records when the first tool call of each
model answer starts, the main session's or a subagent's, by noting which calls
each answer's batch end reports done. Claude Code waits for that hook before
each tool call runs and before each next request to the model, as it waits for
the [permission hook](#permission-prompts), so its records keep the order the
calls ran in. It takes about a thirtieth of a second each time; one that hangs
is ended after 10 seconds, and since it is registered with `"onFailure": "continue"`,
one that fails or is ended lets its call go ahead on every platform
from Claude Code 2.1.295, the first release that reads `onFailure`, Windows
without Git Bash included, save in a session run with
`CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG` where the plugin came through your own
claude.ai account: there Claude Code requires the hook to succeed, and refuses
the call when it fails or is ended. A tool call Claude Code runs for another
session marks this one busy but is no sign that its model answered. A
`StopFailure` that names a subagent ends only
that subagent's [row](#subagents-and-shells), so typing goes on for the turn
that waits on it. A subagent's tool calls start no typing, as the
subagent's work shows in its [own message](#subagents-and-shells); they count as activity
for the turn that waits on the subagent. Each of these hooks acts only on a
JSON object that names one of its own events exactly and carries a non-empty
text session id, as Claude Code's hook input does. Every shell started inside a
session inherits the session's `CLAUDE_PID`, so any of these scripts run there by hand
would mark the session; given nothing on stdin, text, or JSON that names
another event or lacks such a session id, it writes nothing. Given an object of
that shape, built by hand or copied from a real hook, it marks the session as a
real hook would.

The indicator pauses while a permission prompt waits on you, and resumes when
you answer in Telegram, or at Claude's next tool call but `owner_words_due` after an answer
in the terminal. `owner_words_due` marks no activity and lifts no pause,
whoever calls it, so the plugin's call at a turn's end starts no typing and
no stuck notice, and leaves the idle clock as it was.
After 10 minutes with neither activity nor a turn end, leaving out the time a
prompt waited, the indicator stops and the bot sends the [stuck
notice](#stuck-alerts). An interrupt (Esc) runs no hook, so after one the
indicator lasts until the next turn ends or the 10 minutes pass. A message that
arrives while Claude is busy can wait for the next turn. A chat Telegram has
asked to wait gets no indicator until the wait ends ([flood
control](#flood-control)), and it comes back at the next refresh if the turn
still runs.

### Stuck alerts

Two alerts tell you that Claude may be stuck, both from the activity the hooks
record: prompts, the start and end of tool calls but `owner_words_due`, a subagent's
tool calls, and turn ends.

- **The stuck notice** goes to the chat and topic that is typing, when its turn shows no
  activity for 10 minutes (`TELEGRAM_STUCK_MINUTES`): "⚠️ No turn end seen in 10
  minutes: Claude may be stuck, or was interrupted. Typing has stopped." A
  foreground tool call that runs longer than that, such as a long command, gets
  it too, and its back to normal comes at the first tool call of the model's
  next answer, or the turn's clean end, after it, not at the call's end nor at
  the next call of the same answer. A typing chat that is [another bot's](#other-bots) has its notice go
  to `TELEGRAM_ALERT_CHAT` instead.
- **The idle alert** goes to `TELEGRAM_ALERT_CHAT`, when the session shows no
  activity at all for 45 minutes (`TELEGRAM_ALERT_IDLE_MINUTES`), whether or not
  a turn is typing: "⚠️ No activity in this Claude Code session for 45 minutes:
  no prompt, tool call or turn end. It may be stuck." It is off unless that chat
  is set, and runs only in the server that polls the bot. It suits a session
  that runs a turn on a schedule shorter than the idle time, such as a heartbeat
  every 30 minutes; a session that can sit idle longer than that gets the alert
  each time it does. The time counts from the server's start, so a new session
  waits the full time, and leaves out the time a permission prompt waits.

Each alert goes once per silence and once per chat, with Telegram's notification.
"✅ Back to normal: Claude is active again." goes once to each chat that got an
alert, at the first sign after it that Claude's model answers: the first tool
call of a model answer, the main session's or a subagent's, or a turn that ends
without an error. A prompt, a tool call's end, a later call of the same answer,
a turn that ends on an API error and the session's end run the clocks above but
are no such sign, so whatever started a turn, a message, a scheduled task, a
background task or the terminal, neither its failure nor the next turn's start
sends it. Two rare cases can still send it early, since Claude Code's hook input
does not say who asked for a tool call nor its place in its answer: a tool call
another plugin's mod makes between two model answers, and the next call of an
answer whose first call's hook Claude Code ended at its timeout. A chat told by a
[run of failures](#failed-turns) that is still open, or still sending its back to
normal, gets that back to normal in its place, once a turn ends without an
error, unless Telegram refused that chat for good. When the session ends, the server ends with it and sends
no alert, so a session that dies needs a check outside the machine.

### Failed turns

When a turn that a Telegram message started ends on an error, such as an API
error from the model's provider, the chat whose message started it gets one
notice, in the topic that message came from, as its back to normal is:

```
⚠️ Claude's turn ended on an error.
Type: unknown
API Error: 402 Insufficient credits. Add more credits to continue.
You will get a message here when a turn ends without an error.
```

A turn the owner's own-words copy started (see [While Claude
works](#while-claude-works)) counts as a turn his message started, a copy
joined in one turn with another queued prompt included, so his chat gets the
notice.

The type is Claude Code's class for the error, such as `rate_limit`,
`server_error`, `invalid_request` for a refusal, or `unknown`, and the third
line is Claude Code's own error text. The turns that fail after it send
nothing more, until a turn ends without an error: that turn sends "✅ Back to
normal: Claude's turns end without an error again." once to each chat told,
always after its notice, and it stands in for the back to normal of a [stuck
alert](#stuck-alerts) that falls due in that chat while the run is open or still
sending its own, so that alert gets the run's message alone. A notice for [another bot's](#other-bots) chat goes to
`TELEGRAM_ALERT_CHAT`.

The turn-end hook records each `StopFailure` of the main session, and each
`Stop`, under `outcomes/` in the state directory. The server that polls the bot
reads each record a few seconds later, finds the failed turn in the session
transcript the record names, and tells the chats whose messages started that
turn. So:

- A message that arrived while a turn was running, and that Claude Code took
  into that turn, gets no notice of its own when the turn fails.
- A turn that a scheduled task, a background task's notification or the
  terminal started tells nobody, and neither does a subagent's or a helper
  query's failure.
- When a Claude Code release changes the transcript so the turn's start cannot
  be found, the failure tells nobody, and the reason goes to the [server's
  log](#server-log) and to `failure-run.json` in the state directory.

The notice comes 4 to 8 seconds after the failure, or up to about half a
minute later while Claude Code finishes writing the turn. A notice or back to
normal that Telegram refuses or does not answer goes again as soon as Telegram
allows, unless Telegram refuses that chat for good; when Telegram took a
message but its answer was lost, the chat can get that message twice.
`failure-run.json` keeps the run, the chats told and Telegram's answers, so a
restart loses none of them; a `failure-run.json` that holds no run state, cut
short or edited by hand, is replaced by an empty one, with a line in the [server's log](#server-log). A turn that ends on an API error without running
any hook, which some Claude Code releases do, gets no notice; it ends in the
stuck notice instead.

### Permission prompts

When Claude Code asks permission for a tool call, the bot sends the request to
`TELEGRAM_ALERT_CHAT`, the owner's chat, with **See more** for the tool's input
and **✅ Allow** / **❌ Deny** buttons. Only the owner answers it, with a button
or a `yes <code>` / `no <code>` reply. An answer goes to Claude Code, and the
message tapped keeps the outcome. Each answer, tapped or typed, is kept in the
[record of arrivals](#record-of-arrivals); one a crash cut off before the pipe
to Claude Code took it is not sent again, since it answers only the prompt
open when it was given. An answer goes after any burst waiting in the
chat, but never waits for a message of the owner's still being prepared, such
as a voice note in transcription. Anyone else on the allowlist, a person or
[another bot](#other-bots), gets no prompt: a tap of theirs is refused, and
their `yes <code>` reaches Claude as an ordinary message. A forwarded `yes
<code>`, or one an inline bot wrote, reaches Claude as an ordinary message too,
the owner's included, and settles nothing. The answer to a tap
and the edits of the prompt run beside the update loop, the prompt's edits in
the order of the taps, so **See more** then **✅ Allow** leaves the outcome.

The owner chat is the owner's private chat, so its ID is the owner's user ID.
Without `TELEGRAM_ALERT_CHAT`, or with a group's ID there, a prompt reaches no
one on Telegram and waits for an answer in the terminal; the server says so in
its [log](#server-log) when it starts.

A session in bypass mode has already told Claude Code to ask nothing, yet
Claude Code still asks before a Bash command it cannot check, such as a
`bash -c` script it cannot read for removals. In the channel session in that
mode, the plugin's `PermissionRequest` hook answers such an ask itself, and the
bot tells `TELEGRAM_ALERT_CHAT`, the owner's chat, what ran instead of asking:

```
🔓 Allowed · Bash · general-purpose agent
Push job archive to rental and check environment
```

**See more** adds the command. The hook cannot tell Claude Code's checks apart,
so a removal of a home or working folder also runs with only this notice.
Without `TELEGRAM_ALERT_CHAT`, the hook still allows the ask and no one gets
the notice; the server says so in its [log](#server-log) when it starts. Any
other mode, a session that is not the channel, any other tool, and a hook that
fails all leave the ask as above.

### Subagents and shells

Subagents and background shells running together share one live message, with
one line each. Each edit carries every row, so a busy agent cannot delay the
others:

```
🤖 Subagents · 🐚 Shells
1. ⏳ general-purpose · Review PRs 3 and 4 · Checking gate · 4m 31s · 85.4k tokens
2. ✅ Done in 1m 12s · Explore · Find retry logic · 41.3k tokens
3. ⏳ shell · Wait for CI · 2m 5s
4. ❌ Failed after 12s (exit 1) · shell · Run the tests
```

An agent's line changes to `✅ Done in …`, `⏹ Stopped after …` when
interrupted, or `❌ Failed after … (rate_limit) · general-purpose · Review the plan · 85.4k tokens`
when its run ends on an API error, with the error's class as Claude Code names
it, such as `rate_limit`, `billing_error` or `model_not_found`, no class when
Claude Code gives none or calls it `unknown`, and the token count of its last
real request. A workflow's subagents show like any other subagent, under the
label the workflow gave each, and stopping the workflow closes the rows of those
still running as `⏹ Stopped after …`. A shell's line carries the description
Claude gave the command, never the command itself, and its running time. It
changes to `✅ Done in …` when the shell exits with 0,
`❌ Failed after … (exit N)` when it exits with another code, and
`⏹ Stopped after …` when it is stopped, by TaskStop or by the end of the
subagent that started it. A finished row leaves the message five
minutes after the message first shows it finished, so finished rows stop
taking room from the rows still running; a quiet subagent dropped after two
hours leaves the same way, while running and quiet rows stay. Every
row keeps the number it joined with: the numbers of rows that left are not
reused, a row that joins later takes the next number the message has not used,
and a subagent resumed after its row left comes back under its old number. Once
the whole group ends, its final message stays intact with the endings of its
last five minutes, and the next group gets a new one. The header names what the
message carries: `🤖 Subagents`, `🐚 Shells`, or both.

Claude Code ends a subagent's run on an API error in two ways: it runs
`StopFailure` with the subagent's id and the error's class, or, for errors
such as a refusal at the context limit, it runs no hook at all and writes an
entry for the error into the subagent's transcript. The row closes as failed on
the first tick after either is read. A row closed from its transcript opens
again when a newer entry shows the run going on, as after the nudge Claude
Code sends following a cut refusal, so its group's message ends only once the
next tick finds the same entry still the newest, and a tail with no whole
entry confirms nothing. A stop hook's ending is final: one that arrives after
the group ended edits that message once more with it, at the chat's next slot,
unless the row has already left the message or the message already reads as
that edit would leave it, and the rest of the message stays as its last frame
showed it. A newer group in that chat keeps its own message,
and a row that went on in a newer message keeps its earlier line in the first.
A subagent resumed after such an ending takes its earlier run's place, in the
chat where it first appeared. A subagent's failure leaves the turn's
[typing](#typing) on.

A first send of the message that Telegram answers with a 5xx, or never
answers, may still land, so in a server that polls the bot the message is not
tried again until Telegram answers a write that began after it, which the
[probe](#after-telegram-leaves-sends-unanswered) brings about while the session
writes nothing, so its tries no longer pile up one per chat slot inside an
outage; a first send that did land stays in the chat beside the message's next
copy. Any other failure is tried again at the chat's next slot, and five
failures in a row end the message, as before.

When the server shuts down, it makes one last edit of the live message, unless
the message already reads as that edit would leave it: each row still running
reads `🔌 No longer followed after …`, with how long it ran
until then and, for a subagent, its last step and tokens, and every finished
row stays as it was. The server shuts down when its session ends, when the
plugin reloads, and when a running workflow moves to a background session, and
it cannot tell these apart, so the line says only that the row is no longer
followed. The edit keeps the chat's spacing, after any send or edit still on
its way, so the server takes up to 14 seconds to exit.

A server can die before that edit goes out: killed, or with the edit refused,
lost or out of time. So each open message keeps a record under `panels/` in
the state directory, holding the text it should read once its server is gone,
and, while the message is a rich message, the same rows whole as rich text,
rewritten before each edit and, between edits, within 12 seconds of that text
changing while the message already shows its latest frame, and removed while
the message already shows that text, as once every row's ending shows; and
each server holds a lock file there for as long as it lives, which the system
releases however it dies. The server that polls the bot checks those locks on
each tick, edits each message of a server that is gone to its stored text at the
chat's next slot, as a rich message when the record holds rich text, and deletes
its records, then its lock file. A record whose rich edit Telegram refuses keeps
only its plain text, which the next slot edits in. A message whose server was
killed is closed that way once the
next server polls the bot. After a plugin reload, the new server shows the rows
still running in a new message once a chat writes to the bot, for subagents
started in the last 30 minutes.

The plugin's `SubagentStart`, `SubagentStop`,
successful `TaskStop` and `StopFailure` hooks ([hooks/subagent.ts](./hooks/subagent.ts)) record each
subagent under `agents/` in the state directory, and the server reads the
subagent's transcript for its current step and context size, and its meta file
for its description. A workflow's subagent keeps both in the workflow run's
folder, `subagents/workflows/<run id>/` in the session's folder, and the server
finds them there by the subagent's id. A step shows the running tool call's own
description, or the tool with a file name or search pattern (commands, URLs and
queries stay on the machine), then `💭 Thinking…` once the tool returns and
`✍️ Writing…` once the subagent writes its answer.

The same hook on `PostToolUse` for Bash records a shell when a Bash call goes to
the background, with the file Claude Code writes the shell's output to. Claude
Code runs no hook when a shell ends; it appends `[exited with code N]` or
`[killed]` to that file instead, and the server reads the end of the file for
that line. A successful `TaskStop` of a shell also ends its row.

The message goes, without a notification, to the private chat that last wrote
to the bot, kept across restarts as [Typing](#typing) says, or to
`TELEGRAM_ALERT_CHAT` when that chat is [another bot's](#other-bots). Agents
stay in the chat where they first
appeared. The stream checks every three seconds and sends or edits the message
into a chat at most once every 12 seconds: 300 times an hour and 7,200 a day,
below the roughly 10,800 sends and edits into a chat in 24 hours after which
Telegram held two installations' chats for hours. A new step or token count
shows at the next of those slots. While nothing else changes, the clocks move
at that pace: a clock shows seconds under one hour, so it moves every 12
seconds, and minutes from one hour on, so it moves once a minute, at the first
slot after its minute changes. Apart from the frame right after an edit that
got no answer or a server error, an edit still on its way when its server died
included, the message is never edited to the text it already shows in its
form, by its own server or by the server that closes it after a crash: a frame
that reads as Telegram last took it counts as shown, as a "message is not
modified" answer does, and takes no slot. After an edit that gets no answer or
a server error the message's text counts as unknown, and the next frame goes
at the next slot whatever it reads; after a rate limit or any other refusal
Telegram changed nothing, and the message still counts as showing what it
showed. A rate limit on any of the plugin's calls in the chat holds it for as
long as Telegram asks ([flood control](#flood-control)). With
[rich messages](#rich-messages) on,
the message goes as one rich message, one plain paragraph holding every line,
which keeps every row whole up to the cap of 100 rows for rows in English.
Rows shorten only past its size, about 30,000 bytes, or in the plain message
used with rich messages off, which holds 4,096 characters. There the room goes
to the rows that need it: each row gets its whole line or an equal share of the
room the shorter rows leave, whichever is less. A row that still shortens loses
its type first, then its description, in part or whole, then its step, in part
or whole, and never its status, clock or tokens while those fit. A message Telegram
refuses as a rich message goes plain from the chat's next slot and stays plain,
and the server log says so; a later message starts rich again. When what
Telegram answers a rich send or edit with differs from what was sent, as when it
cuts a long rich text without an error, or carries no rich text to compare, the
server log says so once for that message. A group of more than 100 rows shows a
count of the additional agents, prioritizing new rows and unreported endings
over finished history. An explicit interruption in the subagent's transcript
also ends its row on the next stream tick, even when no stop
hook ran; the interruption Claude Code writes when its own process shuts down
does not. That is how a stopped workflow's rows close: Claude Code runs no stop
hook for the subagents the stop ends, and writes the interruption into each
one's transcript. Inactivity alone never counts as completion: a subagent whose
transcript stays unchanged for 30 minutes shows as quiet until its stop
arrives, for up to two hours. A shell never shows as quiet: it may wait in
silence for as long as it runs, and its output file records every ending.

### Rich messages

With `TELEGRAM_RICH_MESSAGES=true`, replies and edits render as Telegram rich
messages: Claude writes GitHub Markdown and Telegram shows native headings,
tables, task lists, quotes, code blocks and collapsible `<details>` sections.
The [subagents message](#subagents-and-shells) goes as a rich message too, of
one plain paragraph that parses no Markdown, so its rows show as written and
whole.
The server parses the Markdown as Telegram reads it, Markdown inside `<details>`
included, and sends it through `sendRichMessage` and `editMessageText`. A `$` in
text goes out escaped, so `$HOME/$USER` stays text rather than a formula, while
code and URLs keep theirs; formulas go in `<tg-math>`. A tag that is not HTML,
such as the `<String>` in `Vec<String>`, goes out as text. A table on the line
right after a paragraph, which Telegram would show as part of that paragraph,
gets one blank line above it, quote markers included, unless that would take its
part past the part's size or block limit or the table past Telegram's 20 columns
or 16 levels, or the table sits where Telegram's reading was never checked, such
as inside raw HTML or with a picture in a cell; such a table goes out as
written. A line written right under another inside a paragraph shows on its
own line: it goes out with two spaces at its end, Markdown's own line break.
A `<details>` summary shows on one line, as Telegram shows every summary.
Code, tables and headings keep theirs, and text and markdownv2 replies are
sent as written. A line next to a picture, a `<br>`, a `<details>` or
`<summary>` tag, or next to or inside an HTML link or block, goes out as
written, since Telegram's reading of a break there was never checked. So do a
footnote's lines, as Telegram ends a footnote at its first line.

A long reply goes out in parts cut between top-level blocks, each within the
size and block count Telegram renders whole. A `<details>` section stays in one
part, and one too big for a part goes out plain. A block too big for one part is
cut where Markdown allows it: a code block is closed and reopened, a table
repeats its header, and a list or quote is cut between its items. Any other
block that big, and any part Telegram refuses as invalid, goes out plain as
written, in ordinary messages. A reply whose text Telegram would find blank
goes as no rich message: with files the files go alone, as they do for a reply
with files and no text at all, and with none the text goes plain, as one
message Telegram refuses in its own words. A part of a longer reply that
Telegram would find blank, such as a paragraph of only no-break spaces, goes as
no message. The parsing runs in a worker, so the bot keeps polling meanwhile,
and text the worker has not split within a few seconds goes out plain. `format:
'text'` or `'markdownv2'` on a call picks those modes instead. A reply or an
edit to [another bot](#other-bots) goes as plain text in any mode. Rich
messages are off by default, as some Telegram clients show them as unsupported.

## Polling ownership

Only a server whose nearest Claude Code ancestor has `claude` as its executable
name and `plugin:telegram@claude-telegram` as a separate argument polls the bot.
An ordinary session, `claude -p`, or `claude mcp list` serves outbound tools
without consuming updates or touching `bot.pid`, so it leaves a live channel's
poller in place. A new channel session still replaces the previous holder,
including an orphan left by a crashed session, and so does the server
`/reload-plugins` starts, also where `CLAUDE_CODE_SHELL_PREFIX` starts it
through a shell.

A server started by hand inside a channel session, from a Bash command or a
hook, serves outbound tools only while `bot.pid` names a live server with a
Claude Code process above it, and its [log](#server-log) names that server's
pid. With no live server, or only an orphan, it polls. The server knows such a
start by `CLAUDE_PID`, which Claude Code 2.1.214 or later sets to its own pid
for the commands and hooks it runs and not for MCP servers. A command that
clears that variable, or an older Claude Code, still takes the bot over: give
such a server its own `TELEGRAM_STATE_DIR`.

The server reads the ancestor tree through `/proc`. If it cannot read the tree,
it writes a warning to its [log](#server-log) and polls as before. On hosts without readable
`/proc`, use a separate `TELEGRAM_STATE_DIR` for probes and ordinary sessions.

## Poll deadlines

Each long poll (`getUpdates`) gets its 30-second poll time plus 15 seconds, and
the start-up calls, `getMe` and `deleteWebhook`, 30 seconds, as does
`setMyCommands`. A poll Telegram
has not answered by then is dropped and its connection closed, its answer never
read, and the next poll goes 3 seconds later from the same offset, so no
message is lost or handled twice. Each poll opens a connection of its own and
closes it once answered, so the poll after a dropped one never waits on an idle
connection opened before the stall, which Telegram may have dropped meanwhile;
every other call shares the pooled connections. A start-up call that fails
is tried again at once, then after a wait that doubles from 0.1 seconds up to 20
minutes. grammY does not try `setMyCommands` again: when polling starts, one
that fails fails silently, as before, and as the [probe after an
outage](#after-telegram-leaves-sends-unanswered) it goes again only on its own
minute. Each failed poll writes one line to the [server's log](#server-log), with its error
and how long it took, such as `telegram channel: poll failed after 45.0 s: no
answer within 45 s`, so a stall shows whether Telegram hung or refused; a
conflict (409) has its own line. The server asks Telegram for its own list of
update kinds, the twenty grammY asked for up to version 1.41 and reactions, so a
grammY release that adds kinds changes nothing it receives.

The replies to `/start`, `/help`, `/status` and `/group`, the pairing reply,
the answer to a group picked after `/group`, and the answers and edits after a
tap run beside the update loop, so a call Telegram never answers holds up no
message. A pairing reply still on its way when the server restarts is lost, and
the sender writes again. Sends from the tools keep grammY's own limit of 500
seconds.

## Flood control

When Telegram refuses a call with 429 (Too Many Requests), the server writes one
line to its [log](#server-log), whichever call it was: a reply, an edit, a reaction, typing,
the [subagents message](#subagents-and-shells), a command reply, a lookup or a
poll. The line names the call, the chat and how long Telegram asks it to wait,
and when that wait ends:

```
telegram channel: flood control on sendMessage to chat <chat>: 429, retry after 1262 s, held until 09:26:46 UTC (Telegram: Too Many Requests: retry after 1262)
```

A call that names no chat, such as a poll or the answer to a tap, says `to no
chat` and holds nothing, and a 429 without a wait says `no retry_after given`
and holds nothing. A caller that already logs its failure, such as a command
reply, an alert or a failed poll, keeps its own line in the log beside this one.

A 429 with a wait on a call to a chat holds that chat until the wait ends, a
read such as the lookup of [another bot](#other-bots) included. While it is
held, [typing](#typing) and the subagents message send nothing to it, and both
come back on their own once the wait ends: typing at its next refresh if the
turn still runs, the subagents message at its next update with what it shows
then. A longer wait extends the hold, and a shorter one never shortens it.
Another bot's chat is held under its `@username`, the name a reply to it goes
by, and typing there checks both names.

Telegram publishes no limit. Two installations' chats were held for hours,
replies included, after about 10,800 sends and edits into each in 24 hours,
nearly all of them edits of the subagents message, while full days of about
9,000 drew no hold. So the subagents message goes into a chat at most 7,200
times a day ([subagents and shells](#subagents-and-shells)).

Everything else still goes to Telegram during a hold: replies, edits and
reactions, command and pairing replies, the answers to taps, permission prompts
and the plugin's own notices. Each is one call made on Claude's request or on an
event, and Telegram's answer to it is the authority: a refused reply says not
sent, with the wait Telegram asks for. Nothing is sent again or queued. A file
lookup and the file download are tried again in `stt.ts` after a 5xx, a 429 or
no answer, outside this watch, which still writes a line for each lookup's 429
(the download goes to the file host directly, past it); the replies, edits and
reactions this section describes keep their single try. A
`.gif` Telegram refuses as an animation with a 400, never a 429, goes once more
as the other images go: one more call for that one part, never a repeat of the
animation. A photo Telegram refuses with a 400, never a 429, goes once more as
a document: a second call for that one part, never a repeat of the photo. The
holds live in the server's memory, so a restart forgets them; the first typing
and subagents call after it then meets Telegram's wait once more, writes its
line and holds the chat again.

### The call record

Every Bot API call the server makes, except its polls, also writes one line to
`logs/calls-<pid>.jsonl` in the state directory, beside the
[server log](#server-log): replies, edits, reactions, typing, the subagents
message, the stuck and idle notices, permission prompts and notices, the
answers to taps, button changes, `getFile` and the start-up calls, whether
Telegram accepted them, refused them or never answered. A file lookup tried
again writes one line for each try. Every server on the
state directory writes its own file, a send-only one in another session
included, and each line is appended synchronously when the answer comes or the
call fails, so the record answers what the bot sent before a block:

```
{"at":"2026-11-02T09:05:44.000Z","pid":1234,"version":"0.0.7-axeg0.34","call":"sendRichMessage","chat":"<chat>","ms":230,"ok":false,"error_code":429,"retry_after":1262}
{"at":"2026-11-02T09:05:44.230Z","pid":1234,"version":"0.0.7-axeg0.34","chat":"<chat>","message_id":4412,"words":"Deploy finished. Merge?","holds":"text"}
```

Each message Claude sends with `reply`, and each text or caption `edit_message`
writes, also leaves a words line in its server's file once Telegram has taken
it, as the second line above: no `call`, the chat (`chat`), the message ID
(`message_id`), its opening words as a reaction quotes them, up to 100
characters, the bot token and any text shaped like one masked as in the server
log (`words`), and for a reply's message what it holds (`holds`: `text`,
`file`, or `caption` for a file whose caption holds text), with the same `at`,
`pid` and `version`. A reaction, and a press that arrives without its message's
words, read the words lines of every server's file for that message and take
the newest, so another session's edit counts too, and fall back to the server's
own memory when no line holds it; `edit_message` with text reads them for what
a message holds when its server does not remember the message, after a restart
or because another session sent it. One read of 13 MB of call files, about what
a busy machine keeps, took about 13 ms, and each server's files add about 25 µs
more.

| Field | What |
| --- | --- |
| `at`, `pid`, `version` | When the answer came or the call failed, in UTC; the server process; the plugin version. |
| `call` | The method, such as `editMessageText`; absent on a words line. |
| `chat` | The chat the call names, a number or a `@username`; left out for a call that names none, such as `getMe` or the answer to a tap. |
| `ms` | How long the call took; `at` minus `ms` is when it left. |
| `ok` | `true` accepted, `false` refused, `null` no answer. |
| `message_id`, `message_ids` | A send's id from Telegram's answer, and an album's every id in order; for an edit, a reaction or a keyboard change, the id it names. |
| `silent` | `true` for a send without a notification: today only the subagents message's. |
| `error_code`, `retry_after` | On a refusal, Telegram's code, and its wait in seconds when it gives one. |
| `not_modified` | `true` when Telegram refused an edit as unchanged. |
| `error` | With no answer, the error's name, such as `HttpError/ECONNRESET`, `HttpError/AbortError` or `HttpError/Error` for a call past its time limit. |
| `lost` | How many call lines this server failed to write since the last one it wrote. |
| `words` | On a words line alone: the opening words a message held when Claude sent it with `reply` or edited it with `edit_message`, up to 100 characters, one line for the send and one for each text or caption edit, of which a reaction quotes the newest; a file's message is named as `(photo: chart.png)`. |
| `holds` | On a reply's words line: what the message holds, `text`, `file` or `caption`. |

A call line holds no message's text, caption, entities, keyboard, rich-message
markdown, file name or contents, nor Telegram's error description or an
error's message, and no line holds the bot token. Each of its fields is written
only in its shape, a number, a boolean, a method name, a chat id or
`@username`, or an identifier, and a value out of shape is left out, or reads
`unknown` for `call` and the parts of `error`. A words line holds the opening
words of Claude's own messages as sent, the bot token, the speech-to-text key
and any text shaped like a bot token reading `<masked>` as in the server log,
which can quote what you wrote or name a file Claude sent; the plugin's own
notices, permission prompts and the subagents message leave none. The file
shows which chats the bot wrote to and when, and those opening words, so it is
0600 in the owner-only `logs/` folder, readable by your account alone. A typing
line takes about 140 bytes, a subagents message edit about 160, and a words
line about 250 for an English opening, under 1 KB at most.

A file past 16 MiB moves to `calls-<pid>.jsonl.1`, replacing the one there, so
a server keeps at most about 32 MiB: at least about four days at the fastest
steady pace, the subagents message every 12 seconds and typing every 4 in one
chat. The turn-end hook's week-old sweep of `logs/` deletes call files too. So
a words line stays on the machine as long as its file keeps it: until 16 to 32
MiB of that server's newer lines push it out, which takes weeks in a quiet
session, or until the first turn end a week after its file was last written, as
happens once its server stops, whichever comes first. A reaction on a message
whose words lines have all gone names it by its number alone, unless the
polling server sent that message itself and still remembers it; once only the
newest has gone, as when the file holding another session's edit is swept
while the reply's line stays, it quotes the newest one left, the words the edit
replaced. A call line that cannot be written is dropped and counted in the next
call line's `lost`; a words line that cannot be written is dropped and counted
nowhere, and the server's own memory still holds that message; the call, its
hold and every log line go on as before.

Not in the record: the polls, whose latest accepted one the
[heartbeat](#polling-heartbeat) keeps and whose failures write their lines to
the log; the file downloads after `getFile`, which are no Bot API calls; calls
another program, another machine or another state directory makes with the
same token; and a call still under way when a server is forced to exit.

To read the day before a block, run `calls.ts` on the bot's machine, or ask a
session there to:

```
bun "$(ls -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/plugins/cache/*/telegram/*/calls.ts | sort -V | tail -n 1)"
```

It reads the state directory the server uses, or the one `--state <folder>`
names, merges every server's files and their `.1` by time, and lists every hold:
a chain of 429s with a wait in one chat. It picks the latest hold whose longest
wait ran past 5 minutes, or else the latest, and prints the 24 hours before its
first refusal in that chat: calls per kind, accepted, refused by code
(Telegram's not-modified answers apart) and with no answer, the subagents
message's edits apart from other edits, totals for other chats and for calls
naming none, calls per UTC hour, and the last 20 calls. `--chat <id or @name>`,
given once or more, reads those chats; `--to <UTC time>` ends the window there,
as `2026-11-02 21:00` or `2026-11-02T21:00:00Z`, a time with no zone being
UTC; `--hours <n>` sets the window's length. It warns when rotation has cut a
server's lines out of the window, counts a line it could not parse and lists a
file it could not read, and reads past words lines, which it counts neither as
calls nor as lines it could not parse. It reads only, and prints to stdout:

```
state folder: <path>
  calls-1234.jsonl: 2772 lines, 2026-11-02T06:50:02.000Z to 2026-11-02T09:06:30.000Z
  lines skipped: 0; lines lost: 0
holds:
  chat <chat>: from 2026-11-02T09:05:44.000Z to 2026-11-02T09:26:46Z, longest wait 1262 s, 2 refusals
block: chat <chat>, first refusal 2026-11-02T09:05:44.000Z (sendRichMessage, wait 1262 s, ends 2026-11-02T09:26:46Z), lifts 2026-11-02T09:26:46Z
window: 2026-11-01T09:05:44Z to 2026-11-02T09:05:44Z, chat <chat>
per call: accepted, refused by code, no answer
  editMessageText (list): 1404 accepted, 174 400 not modified, 0 no answer
  sendChatAction: 1185 accepted, 0 refused, 0 no answer
  sendMessage: 2 accepted, 0 refused, 0 no answer
  sendRichMessage: 2 accepted, 0 refused, 0 no answer
  other chats: 0 calls, 0 accepted, 0 refused, 0 no answer
  no chat: 3 calls, 3 accepted, 0 refused, 0 no answer
per UTC hour:
  2026-11-02T07:00Z: sendChatAction 375, sendMessage 1, editMessageText (list) 499, sendRichMessage 1
  2026-11-02T08:00Z: sendChatAction 750, sendMessage 1, editMessageText (list) 999
  2026-11-02T09:00Z: sendChatAction 60, editMessageText (list) 80, sendRichMessage 1
first call in the window: 2026-11-02T07:05:00.120Z sendChatAction
last calls before the end:
  2026-11-02T09:03:28.120Z sendChatAction ok
  2026-11-02T09:03:29.000Z editMessageText (list) ok
  ...
  2026-11-02T09:03:59.000Z editMessageText (list) ok
  2026-11-02T09:04:00.000Z sendRichMessage ok
```

The subagents message's edits are those of a message its silent send got, by
chat and id, while that send is still in the files; an edit of a message an
earlier server sent counts under other edits. Another bot's chat can appear
under its number and its `@username`; give both with `--chat` to read them
together. To read the call record, the [server log](#server-log) and the
[record of arrivals](#record-of-arrivals) together over a window you choose,
run `timeline.ts` ([Records over a time window](#records-over-a-time-window)).

## Polling heartbeat

After every completed `getUpdates` long-poll, the server rewrites
`poll-heartbeat.json` in the state directory with its pid and the time in epoch
milliseconds, such as `{"pid":1234,"at":1791544879112}`. An idle poll returns at
least every 30 seconds, so a heartbeat that stops advancing for a minute or two
while the process lives means polling has stopped or the server is losing a
conflict (409) to another poller holding the same bot token. The server never
gives up on a conflict: after each one it waits a second longer, up to 15
seconds, so it hears the chat again within 15 seconds of the other poller
stopping. A failed poll writes nothing. The file is for a health check outside
the process; the server never reads it.

## Record of arrivals

`arrivals.jsonl` in the state directory keeps every message, edit, reaction,
button press and permission answer the server admits until it has reached
Claude, a message of any kind included: a rich message, and a message of a
kind the server cannot show, kept with that kind. Before Telegram counts one
delivered, the server writes a first line with its raw update. When a photo's
download or a recording's transcription ends, and before Claude is handed what
the work made, a result line holds it: the transcript, the model that made it
and the recording's path, or the saved photo's path, or the reason it failed,
with the recording's path when it was saved. Once the pipe to Claude Code has
taken it, a closing line holds each step's time in milliseconds (`queued`,
`getFile`, `download`, `transcribe`, `batched` and `total`) and the outcome
(`transcribed`, `untranscribed`, `photo saved`, `photo missing`, `delivered`,
and `unsupported` for a message of a kind the server cannot show, whose notice
names its kind) or the reason. The file survives restarts, so the reason a
voice note went untranscribed stays readable
afterwards. A message handed on at its 300-second mark while its file was
still being tried (see [Voice messages](#voice-messages)) has `retrying_until`
on its closing line, the end of its hour: its first event reached Claude and
its late event is owed. The work's result line is written when the work ends,
before its late event, and a `late` line closes the entry once the late
event's notification resolved, or once the access check found its sender no
longer let in. Each of these lines carries `tries`, each step's count of
tries, when any step was tried more than once.

The polling server waits 10 seconds after Claude Code's `initialized`
notification before it replays anything or polls Telegram: Claude Code drops,
with no error, a channel event that comes before it listens, which on 25
starts took up to 0.9 s after that notification. Telegram and this file keep
what arrives meanwhile, so the first message after a start can take those 10
seconds. Messages still waiting in a burst when the server stops are left to
the next server, since a Claude Code that is exiting takes an event no session
gets. One handed on before a start slower than those 10 seconds listens is
still lost.

Claude Code can also end with events it took and never read. On Linux the
plugin's hooks module ([hooks/reads.ts](./hooks/reads.ts), from Claude Code
2.1.333) notes each event in `reads/` in the state directory just before Claude
reads it, by chat, message and time, never its text, though a reaction's emoji
or a pressed button's label is part of it. Once that Claude Code process has
ended, the next polling server sends again what it was handed after the last
event it noted: not joined to another message, with an `again` line in the
record first, and with a `sent_again` attribute that says why it comes again and
not to act on it twice. If that session too ends before reading it, it comes
again only when that session had noted another event. A late event whose first
event was read goes without it. In doubt nothing is sent, and the event stays
lost: when the session noted nothing itself, as with mods turned off; when more
than ten events are unread; when `arrivals.jsonl` is gone or unreadable; when
the module was loaded again after the hand-over, as by a `/reload-plugins` that
changes it; when `/tui` restarts the same process; when a file in `reads/`
cannot be read; and past 24 hours. An event Claude did read can come back after
a power cut, on a full disk, or when its notes stopped partway, ten at most
from one session. Do not share the state directory with a container: neither
side sees the other's processes.
A file in `reads/` unchanged for seven days is deleted at a polling server's
start.

After those 10 seconds, it hands every message, edit, reaction and
press with no closing line yet, and which is under 24 hours old, the time
Telegram keeps an update, back through the access check, a message or an edit
also through its sender's order, so one a crash, a restart or a shutdown cut
off still reaches the next session, a voice note transcribed: from its result
line when its transcript had been made, with no second download or
transcription, and afresh otherwise, a failed try included. An older one gets a
closing line saying why it was not replayed. Right after that, it resumes each
owed entry, whatever its age, by a path of its own that writes no first line
and sends no first event again: a result line written after the entry's newest
first line goes out as the late event at once; otherwise the work runs again
from the lookup until the stored `retrying_until`, and with that time passed
or speech to text off, the give-up late event goes out at once. Its
[server log](#server-log) gets one line for each owed entry it takes up. A permission answer with no
closing line yet gets a closing line saying it was not sent again. Anything
Telegram sends again that the file already holds from the last 24 hours is
skipped. At its start, the polling server also reads from both files which
messages came in, by chat and message ID alone, so a reaction on one of your
own messages sends nothing after a restart too ([Reactions](#reactions)).
After a rare crash a message, edit, reaction or press can arrive
twice; the record never loses it, save a press whose buttons cannot be recorded as the
next session starts, whose buttons then stay live
([Button presses](#button-presses)). Read together with its copy
`arrivals.jsonl.1` (below), the file lists every message, edit, reaction,
button press and permission answer the server admitted since a given time,
back to the first line of `arrivals.jsonl.1` that a compaction never carries
over, a closing line without `retrying_until`, a `late` line or a `replayed`
line, or that file's last line when it
holds neither, or to its own first line while it has no copy: each first line holds the update
and Telegram's time for it, or, for a button press or a tapped permission
answer, which carry no time of their own, the time the server first got it.
Once the file passes 1 MiB, it is copied to `arrivals.jsonl.1`, and the file
keeps only the entries still on their way, an owed entry's first line, closing
line and newest result line after that first line among them; the next copy waits until the file
has grown by another 1 MiB. The file holds the messages' text and transcripts,
under the state directory's owner-only permissions; a note's transcript stays
in it, or in `arrivals.jsonl.1`, as long as the note's first line does, so a
note a session got but never read can still be read back. A failure to read or
write it goes to the [server's log](#server-log), and the event carries on to
Claude. A message, edit, reaction or press replayed at a server start gets no
own-words copy.

Each line is one JSON object, its times in epoch milliseconds, where the logs
write `at` as UTC text:

| Line | Fields |
| --- | --- |
| `start` | `line`; `update_id` (number); `sent` (number: Telegram's time for the event, or for a button press or a tapped permission answer the time the server first got it); `arrived` (number: when the poll brought it, or a replay's time); `at` (number: when the line was written); `update` (object: the raw update) |
| `result` | `line`; `update_id`; `at`; `outcome` (text: `transcribed`, `untranscribed`, `photo saved` or `photo missing`); as the work made them, `text` (text: the transcript), `path` (text: the saved recording or photo), `transcribed_by` (text: the model) and `reason` (text: why the work failed); `tries` (object of numbers: each step's tries, when any step ran more than once) |
| `done` | `line`; `update_id`; `at`; `chat_id` (text); `message_id` (text: the message, or for a reaction or a press the bot's message); `kind` (text: the event's kind, such as `text`, `photo`, `edit` or `reaction`); `size` (number: a file's, when known); `ms` (object of numbers: `queued`, `getFile`, `download`, `transcribe`, `batched` and `total`, each step that ran); `outcome` (text); `reason` (text, when there is one); `retrying_until` (number: for a message handed on while its file was still being tried, the end of its hour); `tries` (object of numbers, as on `result`); `key` (text) and `session` (text: the Claude Code process's pid and start time), what was handed to whom, on Linux |
| `late` | the `done` line's fields, with `ms` holding the steps that ran and `total`, and `outcome` `transcribed`, `photo saved`, `untranscribed`, `photo missing` or `not admitted`: closes an owed entry |
| `done`, closing a line with nothing handed | `line`; `update_id`; `at`; `outcome` (`not replayed` or `not delivered`); `reason` |
| `again` | `line`; `update_id`; `at`: the event is about to be sent again, since the session it was handed to ended before reading it |
| `replayed` | `line`; `update_id`; `at`: the replay handed the update in and its handler wrote no line of its own |

Every outcome but `not replayed` and `not delivered` means the pipe to Claude
Code took the event, not that Claude read it; on a `late` line, every outcome but `not admitted`, which
says the follow-up never went out since its sender is no longer let in; a `replayed` line, which has no outcome, closes an entry
whose event never reached that pipe. A compaction starts the new file with each
unfinished entry's newest first line and result line, and each owed entry's
newest first line, its closing line and its newest result line after that first
line, which `arrivals.jsonl.1`
also holds, so a reader of both reads such a line once.

## Server log

Claude Code keeps what a plugin's server prints to stderr only until the server
has connected. So the server also writes every line it prints to its own file,
`logs/server-<pid>.jsonl` in the state directory, one file per server process,
before and after it connects. Each line there is one JSON record with the time,
the server's pid, the plugin's version and the text in `log`; a text of several
lines stays one record:

```
{"at":"2026-11-03T13:28:33.120Z","pid":1234,"version":"0.0.7-axeg0.33","log":"telegram channel: shutting down"}
```

The file holds the plugin's own lines, the errors and warnings its libraries
print with `console.error` and `console.warn`, and Bun's process warnings. The
server prints each warning once, as Bun 1.4 prints it with `--trace-warnings`:
its code, its message, where it came from and its detail. The plugin prints
every warning that reaches it, so `NODE_NO_WARNINGS`, `--no-warnings`,
`--disable-warning` and `NODE_REDIRECT_WARNINGS` do not apply to it. An error
passed to the console prints as its name, message and frames, never its own
fields, so the message a failed send carried stays out.

Before a line is written anywhere, the bot token, `TELEGRAM_STT_OPENAI_KEY` and
any text shaped like a bot token read `<masked>`, in the file and on stderr
alike. The lines still carry chat and message IDs, usernames and Telegram's
error texts, which can quote part of a message, and the outage lines below
quote the opening words of each reply they name, or, for a reply with files and
no words, the names of its files, so the folder is owner-only (0700) and each
file 0600.

After Telegram leaves the session's sends unanswered, the server writes one
line when its [record](#after-telegram-leaves-sends-unanswered) opens,
`telegram channel: stall opened: ` and a JSON object with `since` and the send
that opened it, and one once the event's notification resolves, which says
only that the pipe to Claude Code took it, `telegram channel: stall closed: `
and a JSON object with `since`, `until`, the write whose answer closed it
(`closed_by`), whether that was the probe, and each send the event names, with
when its call began and ended and its line in the event. A notification that
fails writes `telegram channel: stall event not handed to Claude` with its
error and the same object instead.

A file past 1 MiB moves to `server-<pid>.jsonl.1`, replacing the one there, so
a server keeps about 2 MiB. The turn-end hook deletes log files untouched for a
week, as it does under `turns/` and `outcomes/`, the [saved copies of the words
sent](#the-saved-copy-of-the-words-sent) through `text_files` included, which
also sit in `logs/`, as `text-<time>-<pid>-<n>.jsonl`. It deletes the [texts of
messages received](#text-as-a-file) under `inbox/texts/` by the same rule. A
line that cannot be written to the file still goes to stderr, and the server
carries on as before. Once
stderr's far end has gone, as when Claude Code exits first, lines still land in
the file, `shutting down` among them. Before the state directory exists, as when
no token was ever set, a line goes to stderr only; Claude Code keeps it, since the
server then exits before it connects.

Beside it, `logs/calls-<pid>.jsonl` holds the [call record](#the-call-record):
a line for each Bot API call the server makes, except its polls, and a words
line with the opening of each message Claude sends with `reply` or writes with
`edit_message`, never on stderr.

The file does not hold Bun's own output for a crash before the log starts or a
runtime panic, `bun install`'s output at start, which Claude Code keeps, or what
the [rich messages](#rich-messages) parser's worker thread prints, which today
is nothing.

## Records over a time window

To read, over a window of your choice and in order, every call the bot made to
Telegram but its checks for new messages, every line the plugin logged and
every message it recorded as it came in, run `timeline.ts` on the bot's
machine, or ask a session there to:

```
bun "$(ls -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/plugins/cache/*/telegram/*/timeline.ts | sort -V | tail -n 1)" --from "2026-11-02 09:00" --to "2026-11-02 10:00"
```

It reads the state directory the server uses, or the one `--state <folder>`
names: every server's call record and log with their `.1`, and the record of
arrivals with its copy. `--from` and `--to` take UTC times as `calls.ts --to`
does, the end left out; `--to` defaults to now, and `--from` to `--hours <n>`
before it, one hour by default. `--chat <id or @name>`, given once or more,
reads those chats. A call is listed when it was under way in the window, at the
time it left, so a call that settled after the window's end counts here and not
in `calls.ts`, which places a call when it settled; a log line at its time; and
each event the [record of arrivals](#record-of-arrivals) holds, when Telegram's
time for it or any of its record's lines falls in the window, or when the
server got it before the window's end and its closing line came at or after the
window's start or has not come yet, at the time the server got it. So a message
sent during an outage and got after it shows in a window over the outage, and
one still on its way shows in every window after it came, an owed entry, whose
late event has not come, among them: its row says so, and its `late` line,
once written, shows with its time and outcome, a `not admitted` one listed
among what was not handed over and never counted as taken. Another bot's chat is
read under its number and its `@username` together once the records tie the
two: by a message from that bot, by the log's `opened chat` line, by an outage
line naming a reply to that bot, or by one message seen under both names in
that private chat; the head says which.

It prints the two arrivals files and each call record and log whose span meets
the window, with their spans, versions and the lines it could not parse, the
other files in one line with their count, each file it could not read, the
call lines lost, and a warning when rotation, compaction or the week-old sweep
has cut the window; then a summary: calls per kind and outcome; every send or
edit Telegram never answered, save one that never left, its connection refused
or its host's name not found, which its reply already called not sent, with
typing and the subagents message's edits given per chat as a count, and
`setMyCommands`, which the server sends when polling starts and as the outage
probe, as one count; failed polls, conflicts and the poll loop's other errors,
such as a refused token, each under its own name; each outage the server noted,
one whose server stopped before it closed said so, since a restart loses that
record; the messages the pipe to Claude Code did not take, and those still on
their way with a late event owed; the longest delay;
and the bot's message ids; then every line in order. Telegram's times are whole
seconds, so a delay can read up to a second long. A button press carries no
time of its own, so it has no delay.

Message ids in private chats and basic groups run on one sequence across all of
the bot's chats, and each supergroup has its own, so the summary reads ids by
sequence, whatever `--chat` names. An id counts for a window when its message
was made in it, and is checked against every id the records hold, so one that
only a record outside the window holds is listed as such. It gives the ids
sent, the ids that arrived, and the ids no record accounts for, each run with
its neighbours and the sends to that sequence's chats that Telegram left
unanswered, with no answer or a 5xx, that left before the later one, save one
that never left, since Telegram can take a send after its call gave up, even
minutes later; a long list gives its count, when the earliest left, and the
latest three. A send whose outcome Telegram never gave and that landed takes
such an id, and so do a message Telegram still holds for the bot or dropped
after 24 hours, a command, a pairing ask, a stranger's message, a send whose
call line was lost, a service message, a group member's message the bot never
gets, a send by another program with the same token, and a call under way when
a server was forced to exit.

It prints no message's text, caption, transcript or file path from the record
of arrivals: the update id it prints finds them there. It does not read the
[saved copies of the words sent](#the-saved-copy-of-the-words-sent). It reads
past the call record's words lines, which hold the opening words of the bot's
messages, and prints none of their words. It prints each log line as the
server wrote it, so its output carries what the server log does. It reads
only, writes nothing, calls nothing, and prints to stdout; a usage error
prints its usage line with exit 1.

An excerpt, chats shown as `<chat>`:

```
state folder: <path>
  arrivals.jsonl.1: 3120 lines, 0 not parsed, 2026-11-01T22:10:04.120Z to 2026-11-02T08:40:11.000Z, whole from 2026-11-01T22:10:05.300Z
  arrivals.jsonl: 212 lines, 0 not parsed, 2026-11-02T08:40:11.300Z to 2026-11-02T10:00:01.400Z
  calls-1234.jsonl: 2772 lines, 0 not parsed, 2026-11-02T06:50:02.000Z to 2026-11-02T10:00:04.100Z, version 0.0.7-axeg0.48
  server-1234.jsonl: 41 lines, 0 not parsed, 2026-11-02T06:50:01.000Z to 2026-11-02T09:32:10.400Z, version 0.0.7-axeg0.48
  other files: 16, none meeting the window, 1 line not parsed among them
  lines not parsed: 1; call lines lost: 0
window: 2026-11-02T09:00:00Z to 2026-11-02T10:00:00Z, chat <chat>
chats:
  @<bot> is <bot's chat>, by its own message, update 900101
calls in the window, chat <chat>: accepted, refused by code, no answer
  editMessageReplyMarkup: 1 accepted, 0 refused, 0 no answer
  sendChatAction: 214 accepted, 0 refused, 126 no answer
  sendMessage: 4 accepted, 0 refused, 1 no answer
  other chats: 0 calls, 0 accepted, 0 refused, 0 no answer
  no chat: 7 calls, 1 accepted, 0 refused, 6 no answer
writes Telegram left unanswered:
  2026-11-02T09:14:03.000Z sendMessage chat <chat>: no answer HttpError/AbortError, 500000 ms
  sendChatAction chat <chat>: 126, first left 2026-11-02T09:14:05.000Z, last 2026-11-02T09:22:25.000Z
  setMyCommands: 6, first left 2026-11-02T09:23:23.000Z, last 2026-11-02T09:30:53.000Z
failed polls: 22, first 2026-11-02T09:14:48.000Z, last 2026-11-02T09:31:36.000Z; conflicts: 0; polling errors: 0
stalls:
  server 1234: since 2026-11-02T09:14:03.000Z, opened 2026-11-02T09:22:23.010Z; closed 2026-11-02T09:31:40.710Z, until 2026-11-02T09:31:40.700Z, by sendChatAction, not the probe; 1 send
arrivals: 4, 4 taken by the pipe to Claude Code (delivered 4), 0 not
  came in, sent in the window: 4; replayed: 0
  longest delay: 1012.1 s, update 900122
message ids, private chats and basic groups, one sequence: 501 to 514
  sent: 501, 503, 512, 514
  arrived: 502, 505, 511
  held only by a record outside the window: 513 (came in, Telegram's time 2026-11-02T10:00:01Z)
  accounted for by no record: 504 (after 503 sent, settled 2026-11-02T09:13:58.210Z, before 505 came in, Telegram's time 2026-11-02T09:14:48Z; sends left unanswered that left before it: 1, 2026-11-02T09:14:03.000Z sendMessage chat <chat>); 506-510 (after 505 came in, Telegram's time 2026-11-02T09:14:48Z, before 511 came in, Telegram's time 2026-11-02T09:40:02Z; sends left unanswered that left before it: 1, 2026-11-02T09:14:03.000Z sendMessage chat <chat>)
timeline:
2026-11-02T09:13:58.000Z call 1234 sendMessage chat <chat>: ok, message 503, 210 ms
2026-11-02T09:14:03.000Z call 1234 sendMessage chat <chat>: no answer HttpError/AbortError, 500000 ms, settled 2026-11-02T09:22:23.000Z
2026-11-02T09:14:48.000Z log  1234 [failed poll] telegram channel: poll failed after 45.0 s: no answer within 45 s
2026-11-02T09:22:23.010Z log  1234 [stall opened] telegram channel: stall opened: {"since":"2026-11-02T09:14:03.000Z", ...}
2026-11-02T09:31:40.120Z in   update 900122 chat <chat> message 505 text: sent 2026-11-02T09:14:48Z, delay 1012.1 s; handed 2026-11-02T09:31:40.400Z, delivered
2026-11-02T09:31:41.000Z in   update 900123 chat <chat> message 503 press: no time of its own; handed 2026-11-02T09:31:41.010Z, delivered
```

## No history or search

Telegram's Bot API offers neither message history nor search, so the bot sees
messages as they arrive. When Claude needs earlier context, it asks you to paste
or summarize it. Photos download on arrival, so that Claude can `Read` them at
once, and other files download on request through their `attachment_file_id`.

## Tests

Run the suite with `bun run test` in this folder; it runs eight test files at a
time. The tests that wait on the server's timers run it on a clock the test
moves forward (`fixtures/clock.ts`), so a 10-second limit or the 1-to-15-second
conflict backoff takes a fraction of a second. Within one server, each timer
fires at its own due time and in its order, and the work it starts runs before
the next timer when that work ends within three turns of the event loop; longer
work, such as a read through `fs/promises`, can land after a later timer of the
same move. Each server's clock keeps when each of its timers falls due, and a
server holding a timer its clock does not know of, or keeping one Bun no longer
holds, fails the test. While a timer of any server falls due within the next
100 ms, the test moves every server 100 ms at a time, so it sees what happened
at most one move late; when none does, it moves them in one move to the moment
the next one falls due, or to the limit of a wait it runs if that comes first,
so a stretch with nothing due costs one move however long it is. It moves the
clock only while no process of the test is working, and once it has read all
each server wrote to an output it still reads. Such a test waits through the
harness (`until`, `wait`, a request), which holds each limit on that clock
alone, and after `until` or a request its next step comes 1 ms after what it
waited for. No wait a test makes through the harness holds a limit in real time
of its own: each test's own limit bounds its real time, so a machine short of
processor time slows a test without failing it before that limit, and a wait a
test leaves running is named when it ends. The stand-in for Telegram holds each
long poll as Telegram does, until an update comes for the bot or the poll's 30
seconds pass. The plugin's own code is the same in tests as in use.

The "Telegram plugin tests" CI job runs the same command and prints the
runner's processors and the suite's time on every run. A run that takes 3
minutes or more fails it, as does any failing test. The suite runs there with
an empty temp folder of its own, and anything a run leaves in it, on a passing
run or a failing one, fails the job too, which names each entry left.

Before it installs anything or runs the suite, the job checks the dependencies
with two rules:

- **The age rule** fails on any `bun.lock` entry the change adds or changes,
  compared whole. It fails when the entry's release is younger than
  `bunfig.toml`'s `minimumReleaseAge` (7 days), when it comes from a source
  other than the registry, or when its tarball or integrity is not the
  registry's for that version.
- **The audit rule** fails on a known advisory once a lock move within
  `package.json`'s ranges can take its fix under the 7-day rule, and names the
  command that takes it.
- An advisory whose fix cannot be taken that way is a warning that says why. It
  passes only when `main` carries the same warning, on the same release, for
  the same cause.
- Both rules fail when a folder above the plugin's holds a `package.json` or a
  Bun lockfile, when git tracks a `node_modules` path in the plugin's folder or
  a folder above it, when `package.json` or `bun.lock` carries a
  `patchedDependencies` key, even an empty one, or holds a key twice in one
  object, or when the registry cannot be read.

### Live check

The tests answer the plugin's Bot API calls with a stand-in for Telegram,
`fixtures/telegram-preload.ts`, which keeps plain texts and captions by the
plugin's own caption rule in `bots.ts`, refuses a photo over the size Telegram
takes as a photo, and an upload of no bytes, with Telegram's code and words,
and answers an animation as Telegram does. `live-check.ts` runs every rule the
stand-in keeps against Telegram itself and against the stand-in, and names each
case where the two differ, so a case that differs in what is kept is a place
where the plugin's rule and Telegram part. It covers plain texts and captions,
the pieces a long reply to another bot goes in, a text holding half of a
surrogate pair, each character Telegram finds blank at both ends of a text, a
text starting with a combining accent or a variation selector, a text and a
caption holding U+200E then U+200F, photos at the edge of Telegram's size limit
for a photo, one byte apart, beside a smaller one Telegram takes as a photo, a
`.webp` photo beside a PNG of the same pixels, an empty document, and two GIFs
sent as animations: one of twenty frames that moves, whose answer must hold an
animation, and one of a single frame, whose answer must hold a GIF document
alone, as Telegram keeps a GIF of one picture; rich messages, whose answers the
stand-in also shapes, are not covered by these cases:

    TELEGRAM_LIVE_CHECK_TOKEN=<bot token> bun live-check.ts --chat <chat id>

`bun live-check.ts --chat <chat id> --photo-edge`, with the same token, finds
the size Telegram takes as a photo whose next byte it refuses, up to the
plugin's own 50MB cap, which sets the plugin's bound for a photo; it runs again
whenever a live run shows the two size cases differing. It exits 0 when it
prints that size, and 2 when it settles nothing or refuses its arguments,
always saying why.

`bun live-check.ts --chat <chat id> --rich-breaks`, with the same token, runs
no stand-in: it sends each line-break shape of `rich.test.ts`
(`rich-breaks.ts`) as a rich message, as written and as the plugin's pass
writes it, reads how Telegram parsed each, and exits 0 when every line the
pass breaks comes back on its own line, each such shape as written comes back
joined, a `<details>` summary written across two lines comes back on one line
in both forms, and a shape the pass leaves because a `<br>` already breaks the
line or a formula or picture stands as a block there comes back that way, 1
when any differs, and 2 when it could not run or delete every message. A shape
that differs is printed with Telegram's reading of each form, and one
Telegram refused with each form's answer, so a refusal the pass brings is
told from one of the shape as written. It checks
first that the pass leaves byte for byte each shape it should leave, and exits
1 before any call when it does not. Five shapes the pass leaves, a formula and
an inline `<code>` across two lines, the line above a `<details>`, a two-line
footnote and a footnote with a second paragraph indented under it, are printed
with Telegram's reading and judged by no rule.

It takes the token from that variable alone and the chat from `--chat`, and
refuses before any call without either. Each message goes to the chat
silently and is deleted once its case is read, and the calls go a second
apart (`--pace <ms>` sets another gap). A call Telegram answers with a 5xx,
or whose connection fails, stops the run, and when that call was a send, the
check warns that one silent message may be left in the chat to delete by hand.
It prints no part of the token, and
exits 0 when every case agrees, 1 when any differs, and 2 when it could not
run every case or delete every message. `bun test` never runs it and CI has
no token for it; `live-check.test.ts` runs it with the stand-in in both
places, and once more with Telegram replayed offline from Telegram's own
answers in the last live run, kept in `fixtures/live-check-telegram.json`, so
the suite fails once the stand-in stops answering a case as Telegram did. A
case added to the check needs its answer from a live run in that file. A byte
count in Telegram's words goes there as `{upload}` where it is the size of the
case's upload and as `{max}` where it is the plugin's bound for a photo
(`PHOTO_MAX_BYTES` in `photo.ts`), never as its digits, and the replay fills
both in before it answers.
