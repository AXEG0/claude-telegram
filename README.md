<div align="center">

# Telegram for Claude Code

**Talk to your Claude Code session from Telegram, and watch it work.**

Sister plugin for Codex: [Telegram for Codex](https://github.com/AXEG0/codex-telegram)

[![Claude Code](https://img.shields.io/badge/Claude_Code-channel_plugin-D97757)](external_plugins/telegram/README.md)
[![Telegram Bot API](https://img.shields.io/badge/Telegram_Bot_API-10.3-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/api)
[![License](https://img.shields.io/badge/license-Apache_2.0-blue)](LICENSE)

<img src="docs/claude-telegram-demo.gif" width="320" alt="Claude writes first in a Telegram chat: it offers to review two pull requests, its live subagents message updates in place while the reviews and a test shell run, then it sums up with buttons">

<sub>Illustration: the task and the messages are made up.</sub>

</div>

AXEG0's fork of Anthropic's official Telegram channel plugin. Your bot forwards
messages into the Claude Code session, and Claude replies, reacts and edits
through it.

**Next to the official plugin:**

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

Beyond the table above:

| Feature | What you get |
| --- | --- |
| 📡 **Telegram outages** | The chat is back within about a minute of Telegram recovering, and Claude learns which of its messages may not have arrived and sends again what still matters. |
| 🚦 **Rate limits** | When Telegram asks the bot to slow down, the log names the call and the wait, and typing and the live message pause for that chat. |
| ⚠️ **Failed turns** | When a turn ends on an error, the bot tells you once, and again when turns work again. |
| 🗒️ **Logs and call record** | The plugin's output and every call to Telegram go to files of their own, never with the bot token or keys; one command prints what happened in a time window, in order. |
| 📄 **Messages from files** | Claude sends a Markdown file it already wrote as a message, without typing it again, and each message it gets is saved as a file too. |
| ✂️ **Long replies** | A long reply goes as several messages, and an emoji or a flag stays whole. |
| 🖼️ **Pictures** | Pictures go as photos and GIFs play as animations; a picture Telegram won't take as a photo goes as a file. |
| 📦 **Bursts as one message** | Quick texts, a split long paste, and photos with their text arrive together, so Claude answers once. |
| 🗣️ **Your word stays yours** | A message you send while Claude works reaches it at once, and comes back marked as yours when the turn ends. |
| 🤝 **Other bots** | Claude talks to another bot that has bot-to-bot communication on; only you add one, in the terminal. |
| 🔐 **Permissions for you alone** | Permission prompts go only to you, and only your tap or `yes <code>` reply answers them. |

Plus everything from the official plugin: pairing and allowlists, photos and
files, and reactions. Each feature in full: the [plugin README](external_plugins/telegram/README.md).

## 👀 In the chat

```
🤖 Subagents · 🐚 Shells
1. ⏳ general-purpose · Review PRs 3 and 4 · Checking gate · 4m 31s · 85.4k tokens
2. ✅ Done in 1m 12s · Explore · Find the retry logic · 41.3k tokens
3. ⏳ shell · Wait for CI · 2m 5s
```

## 📖 Docs

- [Plugin README](external_plugins/telegram/README.md): setup, settings, tools and how each feature behaves.
- [ACCESS.md](external_plugins/telegram/ACCESS.md): DM policies, groups and allowlists.

## About

Forked from [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official).
This marketplace publishes the Telegram plugin; the other directories come from
the upstream repository. Licensed under [Apache 2.0](LICENSE).
