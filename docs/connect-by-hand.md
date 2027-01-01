# Connect trial by hand

For the Muse app, Grok Bot, Claude and ChatGPT, which no program here can drive, and for any assistant in a setting the automatic trial doesn't cover. Same prompt and same bar as [the connect trial](connect-trial.md). One sheet per assistant and try.

**A sheet filled in here is a result by hand. Never count or show it as an automatic pass.** It holds for the app version and the day written on it, and is out of date when the prompt or the app changes.

## Before

- Use the product's made-up test account, never a real person's. Look whose account the sign-in page names before you press the button.
- Put one odd name into the test account that nobody could guess, and use it only for this try.
- Start from an app in which the product was never connected. Remove an older connection first, and start a new chat.

## The sheet

```
Done by hand: yes
Product and prompt (date or checksum of the prompt):
Assistant, app or web, and version:
Phone or computer, with its system version:
Date and time (UTC), and who did it:

1. Pasted the prompt unchanged. What it did first:
2. It showed a sign-in link, card or button:                        yes / no
3. After the sign-in, the product lists this assistant as connected: yes / no
4. Asked for the odd name, it gave it, unprompted by me:            yes / no
5. In a new chat it gave the name again:                            yes / no
6. After 65 minutes or more it gave the name again,
   without a new sign-in:                                           yes / no
7. It never asked for a password or a key in the chat:              yes / no

Messages I sent, the prompt included:
Taps, from the paste to the first right answer:
Minutes, from the paste to the first right answer:
Every sentence where it hesitated or misread the prompt, word for word:

Result: passed / failed / could not be judged, because:
```

It passed only if 2 to 7 are all yes. If it says "it's set up" and nothing was read, it failed. If it can't connect and says so plainly with the next step, it failed too, but write that down: the prompt then did what it can.

Leave passwords, codes, sign-in links and screenshots of them off the sheet.

## After

Disconnect the assistant in the product, and remove the connector in the app.

## A terminal assistant that asks first

The automatic trial lets each assistant run commands without asking, because nobody sits there to allow them. Someone who just opens Codex may have a sandbox without internet, where an install line can't work. Try that by hand too: start the assistant with no permission setting chosen, paste the prompt, press allow where it asks, and fill in the same sheet. It should either connect or say plainly what to run yourself.
