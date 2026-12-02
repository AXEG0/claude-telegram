<div align="center">

# Telegram for Claude Code

**Talk to your Claude Code session from Telegram, and watch it work.**

Sister plugin for Codex: [Telegram for Codex](https://github.com/AXEG0/codex-telegram)

[![Claude Code](https://img.shields.io/badge/Claude_Code-channel_plugin-D97757)](external_plugins/telegram/README.md)
[![Telegram Bot API](https://img.shields.io/badge/Telegram_Bot_API-10.3-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License](https://img.shields.io/badge/license-Apache_2.0-blue)](LICENSE)

<!-- Demo placeholder: a screen recording of a real session replaces the line below. -->
<sub>🎬 Demo recording coming soon.</sub>

</div>

A fork of Anthropic's official Telegram channel plugin: your bot forwards your
messages into a Claude Code session, and Claude replies, reacts and edits
through it.

## 🆚 Official plugin vs this one

| | [Official plugin](https://github.com/anthropics/claude-plugins-official/tree/main/external_plugins/telegram) | This plugin |
| --- | --- | --- |
| ⌨️ **Typing** | Once, for up to 5 seconds, when a message arrives | Stays on for the whole turn |
| 🎙️ **Voice notes** | Reach Claude as a file to download | Reach Claude as text, transcribed by OpenAI with your key |
| ↩️ **Replies** | Claude doesn't see the message you replied to | Claude sees the message you replied to and the part you quoted |
| ✏️ **Edits and reactions** | Not passed on | Reach Claude as an edit of that message, or as your reaction to it |
| 🔘 **Buttons** | Only on permission prompts | Claude puts answer buttons under its questions, and your tap reaches it |
| 📝 **Formatting** | Plain text, or MarkdownV2 that Claude has to escape | With rich messages on, headings, tables, task lists and collapsible sections |
| 🤖 **Subagents and shells** | Not shown | One live message in your chat lists them while they run |
| 🚨 **A stuck turn** | No notice | The bot tells you after 10 minutes with no activity, and again when Claude is back |

Both have pairing, allowlists, photos and files.

## 🚀 Quick start

```sh
claude plugin marketplace add AXEG0/claude-telegram
claude plugin install telegram@claude-telegram
claude --dangerously-load-development-channels plugin:telegram@claude-telegram
```

Claude Code shows a development-channels warning at start because, while
channels are in research preview, only the channel plugins in Anthropic's
official marketplace are on its default allowlist
([channels](https://code.claude.com/docs/en/channels#research-preview),
[channels reference](https://code.claude.com/docs/en/channels-reference#test-during-the-research-preview)).

Then give the bot its token with `/telegram:configure` and pair your account.
The [setup guide](external_plugins/telegram/README.md#quick-setup) walks
through BotFather, the token and pairing. With the official plugin installed,
disable it first (`claude plugin disable telegram@claude-plugins-official`):
both share the same token and pairing.

Turn on the optional features in `~/.claude/channels/telegram/.env`:

```sh
# Rich messages
TELEGRAM_RICH_MESSAGES=true
# Voice messages as text
TELEGRAM_STT_OPENAI_KEY=sk-...
```

## ✨ Features

<details>
<summary>Everything it does, in detail</summary>

| Feature | What you get |
| --- | --- |
| ⌨️ **Typing for the whole turn** | "typing…" stays on while Claude works, whoever started the turn; a turn no message started types in the private chat that last wrote, after a restart too. Running the typing hooks by hand in the session, with nothing or junk on stdin, neither stops nor starts it. |
| 🚨 **Stuck alerts** | The bot tells you when a turn shows no activity for 10 minutes, or, with an alert chat set, the whole session for 45, and again when Claude is back: once its model answers, never at a turn that ends on an API error or at a turn's start, whatever started the turn, save two rare cases the plugin's README names. |
| 📡 **Through Telegram's bad minutes** | A poll Telegram never answers is dropped after 45 seconds and the next goes 3 seconds later, so the chat is back within about a minute of Telegram recovering, and each failed poll leaves a line in the log. A send Telegram may still deliver says so, in a result that is no error, and the plugin never sends it again itself. Once Telegram answers the bot's writes again, Claude gets [one note](external_plugins/telegram/README.md#after-telegram-leaves-sends-unanswered) naming each of its messages whose delivery was unknown, sends again what still matters, marked as a possible repeat, asks another bot first, and repeats a question without buttons unless its reader says the first never came; the note also warns that messages to Claude from the last day may still arrive late. After an answer of unknown fate, the live subagents message's first send is not tried again until Telegram answers the bot again. The bot's replies to commands and pairing and its answers to a tap run beside the update loop, so one Telegram never answers holds up no message, while a tap waiting for another change of buttons holds back other messages for up to 10 seconds per Telegram call made under it. |
| 🚦 **Rate limits leave a trace** | When Telegram tells the bot to slow down, the log gets one line naming the call, the chat and how long Telegram asks it to wait. While that wait runs, typing and the live subagents message send nothing to that chat, a chat with another bot included, and both come back by themselves once it ends. Replies, edits and reactions still go to Telegram, and a refused reply tells Claude it was not sent and how long to wait. Nothing is sent again or queued. A file lookup or download Telegram slows is a read, tried again after the wait it names. |
| 🗒️ **A log that outlasts start-up** | Claude Code keeps a plugin's output only until the plugin has started. Every line the plugin prints, its libraries' errors and Bun's warnings included, also goes to [a file of its own](external_plugins/telegram/README.md#server-log), one per plugin start, with the time and the plugin's version, so a notice that failed to send or a rate limit stays readable afterwards. The bot token and the speech-to-text key never reach it. A file past 1 MiB is set aside and a fresh one starts, only the last one set aside is kept, and files untouched for a week are deleted. If the file can't be written, the plugin carries on as before. |
| 📊 **A record of every call** | Every call the bot makes to Telegram, except its checks for new messages, leaves one line in [a file of its own](external_plugins/telegram/README.md#the-call-record): when, which kind, which chat, how long it took, and whether Telegram accepted it, refused it (with its error number and wait) or never answered. Beside the calls, the first 100 characters of each message Claude sends and of each edit it makes, the newest of which a reaction quotes; never the rest of a message's text, a file's contents or the bot token. One command prints the day before Telegram's latest block: calls per kind and per hour, with the subagents message's edits apart. A file past 16 MiB is set aside and a fresh one starts, and files untouched for a week are deleted. If the file can't be written, the plugin carries on as before. |
| 🔎 **What happened, in order** | One command prints, for a time window you pick, every call the bot made to Telegram but its checks for new messages, every line the plugin logged and every message the plugin recorded as it came in, in the order it happened: each call with Telegram's answer, failed checks for new messages marked, and each message with how late it arrived and whether the pipe to Claude Code took it. A summary on top names the sends Telegram never answered, any outage the plugin noted, the messages not handed over, and which of the bot's message numbers no record accounts for. It prints no message's words from the record of arrivals, only the log's own lines as the plugin wrote them, reads only and writes nothing. |
| ⚠️ **Failed turns** | When a turn your message started ends on an error, such as the model's provider refusing every call, the bot tells you once, with the error's type and Claude Code's text, and again when turns end without an error, a message that then stands in for a stuck alert's back to normal that falls due while the run is open. |
| 🤖 **Live subagents and shells** | Concurrent subagents and background shells share one live message in the private chat that last wrote, a restart included, updated at most once every 12 seconds per chat, and only when what it shows changes, or once after an edit that got no answer or a server error: one row each with step, time and tokens, or a shell's description and time. A row ends as Done, Failed (with a shell's exit code, or the class of the API error a subagent's model call ended on), Stopped, or No longer followed once its server stops. A workflow's subagents show under the labels the workflow gave them, and stopping the workflow closes their rows still running as Stopped. A finished row leaves the message five minutes after it first shows finished. When a server dies before it can close its message, the next server that polls the bot closes it. |
| 📄 **Messages from files** | Claude sends or edits a message whose text is a Markdown file it already wrote, by its path, instead of typing the whole text out again for each chat: the file's text goes as the message itself, never as an attached document, with the same formats, splitting and buttons as typed text. Several files join into one message, so each chat can get only the sections meant for it. The channel's own files are refused, and so are binary files, files with no text Telegram would keep, and more than 256 KiB in all. The answer names a copy of the exact words sent, kept on the machine that sent them, and deleted, as the plugin's log files are, once untouched for a week, and sooner, oldest first, once all copies together pass 64 MiB. It works the other way too: the words of each message Claude gets, a long paste joined whole, are also saved as a file named on the message, so Claude keeps them or sends them on without typing them again; such a file goes at the first turn end after a week untouched, or sooner, oldest first, as the server keeps them all within about 64 MiB of disk. |
| 📝 **Rich messages** | Headings, tables, task lists, code and collapsible sections render natively in Telegram. A format the plugin does not take, such as `markdown`, is refused with an error naming the formats, and nothing is sent. Whether or not rich messages are on, a rich message sent or forwarded to the bot reaches Claude as Markdown, its files ready to download, and a message of any kind the plugin cannot show, from someone the bot lets in, reaches Claude by name, never dropped. |
| ✂️ **Long replies** | A reply longer than one Telegram message goes as several, none left blank for Telegram to refuse unless the whole text is blank. In your chat each cut falls between whole characters, so an emoji or a flag never breaks in two unless your split limit is shorter than it; in a reply to another bot an emoji or a flag can be cut between its parts, and the receiving plugin glues it back whole. |
| 🖼️ **Pictures that arrive** | Pictures Claude sends show as photos, and a GIF of any size that Telegram takes as moving plays as an animation instead of showing its first frame as a still photo, and one it does not, such as a GIF of one picture, arrives as a GIF file; in a group whose settings keep out GIFs, it still arrives, as the other pictures do. One Telegram will not take as a photo, such as a one-line screenshot far wider than high or a picture over 10 MB, goes as a file in its place, so such a picture no longer stops a reply after its text, and Claude is told which went as files and why. |
| 🎙️ **Voice messages** | Voice notes, audio and video notes reach Claude as text, transcribed by OpenAI. A slow download or transcription holds up no other chat, reaction or press, your own messages keep their order, and a note or photo Telegram or OpenAI is slow to hand over is tried again for an hour: it arrives on time without its transcript or picture, and they follow as soon as they come, or the reason once the plugin gives up, a restart in that hour included. A message, reaction or button press a crash or a restart cut off reaches the next session. A note's words are kept on disk the moment it is transcribed, so they outlast a session that hangs or restarts before reading them, and a note transcribed before a crash or a restart cut it off is not transcribed again. |
| 📦 **Bursts as one message** | Quick texts, a long paste Telegram split, and photos or documents with the text sent beside them arrive together, so Claude answers once. A forward, or a message sent through an inline bot, arrives on its own, marked with where it came from. |
| ↩️ **Reply context** | Claude sees the message you replied to and the part you quoted, from a rich reply too. |
| 🗣️ **Your word stays yours** | A message you send while Claude works reaches it at once, as before, and Claude Code marks it as not from you; when that turn ends, the plugin sends [your own words back once as yours](external_plugins/telegram/README.md#while-claude-works). Anyone else's message, a forward, an inline bot's message, a quote and a file stay data. |
| ✏️ **Edits** | Edit a message you sent, and Claude gets its new text as an edit of that message. |
| 👍 **Reactions** | React to a message the bot sent, and Claude gets the emoji at once as your reaction to that message, with its opening words, on a message sent before a restart or by another session too. |
| 🔘 **Answer buttons** | Claude puts buttons under a question, such as Yes and No, or under a file it sends on its own, with no line of words before it; your press reaches Claude once, as your choice on that message, and once more when a working session's turn ends (see Your word stays yours), and the buttons then show what you picked. |
| 🤝 **Other bots** | Claude talks to another bot that has bot-to-bot communication on, and the live subagent message and stuck alerts that would go to the bot go to you. Chat IDs are numeric: only you add another bot, in the terminal, with `/telegram:access bot <id> @username`, and Claude then reaches it before it has written. A chat not on your list is refused with the command that adds it, its ID filled in, for a person, another bot or a group; a group Telegram moved to a new ID names the command that adds the new one with the old one's settings and asks you to keep the old one on your list, so a later send to it still finds the new one, or, once the new one is allowlisted, says a new message goes there; and a first message to a bot added without its username fails naming the command that stores it. A reply reaches another bot on this plugin as one message, within a burst's limits, but for a text that has to be cut into a piece under 4000 characters, after which the receiving plugin waits only briefly for the next, so it can arrive as two: any files go first, as one album of documents, with the text as the album's caption or right after it. The reply's answer says which message holds the text, a file's caption included, and `edit_message` corrects the text there. |
| 🔐 **Permissions for you alone** | Permission prompts go only to you, and only your tap or `yes <code>` reply answers them. In bypass mode, a Bash ask is allowed with a notice to you instead of a prompt. |

Plus everything from the official plugin: pairing and allowlists, photos and
files, and reactions.

</details>

## 👀 In the chat

```
🤖 Subagents · 🐚 Shells
1. ⏳ general-purpose · Review PRs 3 and 4 · Checking gate · 4m 31s · 85.4k tokens
2. ✅ Done in 1m 12s · Explore · Find the retry logic · 41.3k tokens
3. ⏳ shell · Wait for CI · 2m 5s
```

<div align="center">

<img src="docs/claude-telegram-demo.gif" width="320" alt="Claude writes first in a Telegram chat: it offers to review two pull requests, its live subagents message updates in place while the reviews and a test shell run, then it sums up with buttons">

<sub>Illustration: the task and the messages are made up.</sub>

</div>

## 📖 Docs

- [Plugin README](external_plugins/telegram/README.md): setup, settings, tools and how each feature behaves.
- [ACCESS.md](external_plugins/telegram/ACCESS.md): DM policies, groups and allowlists.

## About

Forked from [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official).
This marketplace publishes the Telegram plugin; the other directories come from
the upstream repository. Licensed under [Apache 2.0](LICENSE).
