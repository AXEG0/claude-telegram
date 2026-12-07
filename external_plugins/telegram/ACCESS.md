# Telegram — Access & Delivery

A Telegram bot is publicly addressable. Anyone who finds its username can DM it, and without a gate those messages would flow straight into your assistant session. The access model described here decides who gets through.

By default, a DM from an unknown sender triggers **pairing**: the bot replies with a 6-character code and drops the message. You run `/telegram:access pair <code>` from your assistant session to approve them. Once approved, their messages pass through.

All state lives in `~/.claude/channels/telegram/access.json`. The `/telegram:access` skill commands edit this file; the server re-reads it at every inbound message and tool call, so changes take effect without a restart. Set `TELEGRAM_ACCESS_MODE=static` to pin config to what was on disk at boot: a change, a bot added with `bot <id> @username` included, then takes effect after `/reload-plugins` or a session restart, and pairing is unavailable since it requires runtime writes.

Only the owner changes access, in the terminal. The skill refuses a request that arrives through a channel message, such as a Telegram message asking to be allowlisted or to add a bot.

## At a glance

| | |
| --- | --- |
| Default policy | `pairing` |
| Sender ID | Numeric user ID (e.g. `412587349`) |
| Group key | Supergroup ID (negative, `-100…` prefix) |
| `ackReaction` quirk | Fixed whitelist only; non-whitelisted emoji silently do nothing |
| Config file | `~/.claude/channels/telegram/access.json` |

## DM policies

`dmPolicy` controls how DMs from senders not on the allowlist are handled.

| Policy | Behavior |
| --- | --- |
| `pairing` (default) | Reply with a pairing code, drop the message. Approve with `/telegram:access pair <code>`. |
| `allowlist` | Drop silently. No reply. Useful if the bot's username is guessable and pairing replies would attract spam. |
| `disabled` | Drop everything, including allowlisted users and groups. |

Under every policy, and in groups too, a message the bot itself sent, such as Telegram's notice of a pin it made, is dropped: it never reaches Claude and never gets a pairing code.

```
/telegram:access policy allowlist
```

## User IDs

Telegram identifies users by **numeric IDs** like `412587349`. Usernames are optional and mutable; numeric IDs are permanent. The allowlist stores numeric IDs: `allow`, `bot`, `group add` and `--allow` take only a number without a leading zero, so `allow @somebot` writes nothing, and the outbound tools refuse a `chat_id` that is not numeric. `remove` takes any entry present, so an entry stored before this check can still be removed.

A numeric ID the outbound tools refuse because it is not on the allowlist comes back with the command that adds it: `group add <id>` for a negative ID; for a positive one, `allow <id>` or `bot <id> @username`, whichever fits a chat the server has heard from or looked up since it started, and both for one it has not.

Pairing captures the ID automatically. To find one manually, have the person message [@userinfobot](https://t.me/userinfobot), which replies with their ID. Forwarding any of their messages to @userinfobot also works.

```
/telegram:access allow 412587349
/telegram:access remove 412587349
```

## Groups

Groups are off by default. Opt each one in individually.

```
/telegram:access group add -1001654782309
```

Supergroup IDs are negative numbers with a `-100` prefix, e.g. `-1001654782309`. To find one, add your bot to the group, then send `/group` to the bot in your private chat with it and pick the group from the list Telegram shows: the bot answers with the `/telegram:access group add <id>` line to run in Claude Code, and keeps nothing. Picking a group already on the allowlist says so. Only a sender on `allowFrom` gets the button. Adding [RawDataBot](https://t.me/RawDataBot) to the group temporarily also works (it dumps a JSON blob including the chat ID).

With the default `requireMention: true`, the bot responds only when @mentioned or replied to. Pass `--no-mention` to process every message, or `--allow id1,id2` to restrict which members can trigger it.

A group's settings cover all its topics. In a group with topics, the server records each topic's number and name from the notices of a topic's creation, rename, close and reopen, in every allowlisted group, one that needs a mention included, while a group that needs a mention drops the notices themselves, as it drops a pin (see the README's [Topics](./README.md#topics)).

When Telegram moves a group to a new ID, as it does when a group becomes a supergroup, a send, edit or reaction to the old ID fails naming the new one and the command that allowlists it with the old group's settings, such as `group add <new id> --no-mention --allow <ids>`; an entry in a shape the command cannot write is named for copying in `access.json` by hand. Until then the group's new messages are dropped, since the new ID has no entry. Picking the group with `/group` shows the new ID, but its line is the plain `group add`, which does not keep the old group's settings; admit a moved group with the command a send to the old ID names, or with `group add <new id>` and the old entry's `--no-mention` and `--allow` flags. Keep the old ID on the allowlist: while it stays and the new ID is allowlisted, a send to the old ID fails saying a new message to that group goes to the new ID, with no command; once the old ID is removed, such a send is refused as any group not on the list is, naming `group add` for the old ID.

A press on [answer buttons](./README.md#button-presses) Claude put under a message in the group counts from any member the group admits, with no mention needed. The first press answers for everyone.

```
/telegram:access group add -1001654782309 --no-mention
/telegram:access group add -1001654782309 --allow 412587349,628194073
/telegram:access group rm -1001654782309
```

**Privacy mode.** Telegram bots default to a server-side privacy mode that filters group messages before they reach your code: only @mentions and replies are delivered. This matches the default `requireMention: true`, so it's normally invisible. Using `--no-mention` requires disabling privacy mode as well: message [@BotFather](https://t.me/BotFather), send `/setprivacy`, pick your bot, choose **Disable**. Without that step, Telegram never delivers the messages regardless of local config.

## Other bots

Another bot reaches Claude through this one, and gets Claude's replies, when both bots have bot-to-bot communication on in BotFather. Add it with its numeric ID and its username:

```
/telegram:access bot 7012345 @somebot
```

The ID goes into `allowFrom`, and the username, without the `@`, into `botUsernames`, keyed by the ID. The username is never an identity: the server uses it only to open the first chat with a bot that has never written to this one, a chat Telegram's `getChatMember` by ID answers with "chat not found". Before anything is sent, Telegram must return the allowlisted ID for that username, and describe the chat as a bot; the reply then goes to the username Telegram gives, once that username returns the same ID too. A check that fails sends nothing. `remove <id>` deletes both entries.

The ID must be positive, and the username 5 to 32 letters, digits and underscores ending in `bot` in any case. The server ignores an entry that is not, or whose ID is not in `allowFrom`; `/telegram:access` lists such entries as ignored.

## Mention detection

In groups with `requireMention: true`, any of the following triggers the bot:

- A structured `@botusername` mention, in a rich message too
- A reply to one of the bot's messages. In a topic, every message replies to the topic's first message; that counts as no reply, even when the bot sent it.
- A match against any regex in `mentionPatterns`, over a rich message's text too

```
/telegram:access set mentionPatterns '["^hey claude\\b", "\\bassistant\\b"]'
```

## Delivery

Configure outbound behavior with `/telegram:access set <key> <value>`.

**`ackReaction`** reacts to inbound messages on receipt. Telegram accepts only a **fixed whitelist** of reaction emoji; anything else is silently ignored. The full Bot API list:

> 👍 👎 ❤ 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨‍💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡

```
/telegram:access set ackReaction 👀
/telegram:access set ackReaction ""
```

**`replyToMode`** controls threading on chunked replies. When a long response is split, `first` (default) threads only the first chunk under the inbound message; `all` threads every chunk; `off` sends all chunks standalone. In a topic, every chunk goes to the first chunk's topic, threaded or not.

**`textChunkLimit`** sets the split threshold. Telegram rejects messages over 4096 characters.

**`chunkMode`** chooses the split strategy: `length` cuts at the limit, moved back to the last place between two whole characters, so an emoji, a flag or an accented letter never breaks across two messages unless the limit is shorter than that one character; `newline` prefers paragraph boundaries and falls back the same way. Neither sends a part Telegram would find blank, such as a line break left after a cut, unless the whole text is blank, which goes, in any format, as one plain message Telegram refuses, or as none when the reply carries files.

Neither applies to a reply to [another bot](#other-bots), with files or none: its text rides as the first file's caption, or goes in pieces of up to 4096 characters after any files, each cut where Telegram keeps every character whenever the text can be cut so, as the README's Other bots section describes.

## Skill reference

| Command | Effect |
| --- | --- |
| `/telegram:access` | Print current state: policy, allowlist, pending pairings, enabled groups, and how to find a group's ID with `/group`. |
| `/telegram:access pair a4f91c` | Approve pairing code `a4f91c`. Adds the sender to `allowFrom` and sends a confirmation on Telegram. |
| `/telegram:access deny a4f91c` | Discard a pending code. The sender is not notified. |
| `/telegram:access allow 412587349` | Add a user ID directly. Takes a numeric ID only. |
| `/telegram:access bot 7012345 @somebot` | Add [another bot](#other-bots): its ID to `allowFrom` and its username to `botUsernames`. |
| `/telegram:access remove 412587349` | Remove from the allowlist, and the ID's entry in `botUsernames`. |
| `/telegram:access policy allowlist` | Set `dmPolicy`. Values: `pairing`, `allowlist`, `disabled`. |
| `/telegram:access group add -1001654782309` | Enable a group. Flags: `--no-mention` (also requires disabling privacy mode), `--allow id1,id2`. |
| `/telegram:access group rm -1001654782309` | Disable a group. |
| `/telegram:access set ackReaction 👀` | Set a config key: `ackReaction`, `replyToMode`, `textChunkLimit`, `chunkMode`, `mentionPatterns`. |

## Config file

`~/.claude/channels/telegram/access.json`. Absent file is equivalent to `pairing` policy with empty lists, so the first DM triggers pairing.

```jsonc
{
  // Handling for DMs from senders not in allowFrom.
  "dmPolicy": "pairing",

  // Numeric user IDs allowed to DM. Only a list counts: any other value
  // admits nobody.
  "allowFrom": ["412587349", "7012345"],

  // Groups the bot is active in. Empty object = DM-only.
  "groups": {
    "-1001654782309": {
      // true: respond only to @mentions and replies.
      // false also requires disabling privacy mode via BotFather.
      "requireMention": true,
      // Restrict triggers to these senders. Empty or absent = any member
      // (subject to requireMention); a value that is not a list admits nobody.
      "allowFrom": []
    }
  },

  // Another bot's username by its ID, written by /telegram:access bot. Used
  // only to open the first chat with a bot that has never written.
  "botUsernames": { "7012345": "somebot" },

  // Case-insensitive regexes that count as a mention.
  "mentionPatterns": ["^hey claude\\b"],

  // Emoji from Telegram's fixed whitelist. Empty string disables.
  "ackReaction": "👀",

  // Threading on chunked replies: first | all | off
  "replyToMode": "first",

  // Split threshold. Telegram rejects > 4096.
  "textChunkLimit": 4096,

  // length = cut at limit. newline = prefer paragraph boundaries.
  "chunkMode": "newline"
}
```
