# usage-bars

A Claude Code mod that puts your plan usage in a band right above the chat box:

![usage-bars above the chat box in the Claude desktop app](assets/screenshot.png)

- Shows your 5-hour and weekly limits, each with a countdown and the exact reset date and time.
- Shows a Fable bar only when your plan has a separate Fable limit.
- Thin blue bars like the app's own usage card; amber at 70%, red at 90%.
- Reads the same numbers as the app's usage card, refreshing every 2 minutes and after each reply.
- Shows the bars as soon as a chat opens, before you send anything: it draws your last reading straight away, then refreshes it.
- Uses none of your usage: it only reads your limits, using your existing Claude sign-in, and never sees your token.

Needs a Claude subscription (Pro, Max, Team or Enterprise) signed in to Claude Code.

## Install

At the prompt of a terminal session:

```
/plugin install usage-bars --marketplace Jacob-Potts/usage-bars
```

Answer `y` to add the marketplace, then pick a scope. Or, from a shell:

```
claude plugin install usage-bars --marketplace Jacob-Potts/usage-bars
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `Jacob-Potts/usage-bars`, then Add plugin.

## Old chats and new chats

- **New chats:** once installed (user scope), every chat you start shows the bars right away, before your first message.
- **Old chats:** the mod loads whenever a chat starts, so any older chat you reopen or resume shows the bars too. Nothing to do per chat.
- **A chat that is open while you install or update:** run `/reload-plugins` in it, or close and reopen it.

## Updating

When a new version is posted here, update with:

```
claude plugin update usage-bars@usage-bars
```

then run `/reload-plugins` in any open chat (or reopen it). Every chat, old or new, uses the updated bars from then on.

## License

MIT
