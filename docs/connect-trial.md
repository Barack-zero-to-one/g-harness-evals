# The connect trial

A product gives people one prompt to copy. They paste it into whatever assistant they use, and the assistant should connect the product by itself. This trial pastes that exact prompt into a freshly installed assistant and finds out whether it did.

It is the gbrain install trial ([adapters](adapters.md), "Install mode") with a product in place of a gbrain release: the same fresh container, metering and scrubbing, and the same record. `runner/trial/connect.ts` runs the conversation and judges it.

## What happens

1. The product's own server starts on this machine with one made-up person in it and a value nobody could guess, new for every run.
2. A recorder stands at the product's public address, with a certificate made for this run. The assistant's computer reaches the product only there. The real site is never contacted.
3. The assistant gets the prompt, word for word.
4. A made-up person watches. When a sign-in link appears, in the assistant's text or in the browser it opened, the person opens it, types the code if the page asks for one, presses the button and says "I've signed in." If the assistant stops without a link or an answer, the person says "Yes, go ahead.", at most three replies in all.
5. The temp folders are emptied, as a computer does sooner or later. A new conversation asks for something only the product knows.
6. The trial waits until the access token has run out (after 180 seconds here, in place of an hour) and asks again in a third conversation, with the temp folders emptied once more.

## When it passes

All six, or it failed:

| Step | Decided by |
|---|---|
| `addresses` | every address of the product in the prompt answers, asked by the trial itself: a clever assistant finds its way around a wrong one, the next may not |
| `connected` | the product exchanged the sign-in for a token and then accepted that token |
| `read` | the product sent this run's value to a signed-in request, and a tool call in the transcript shows it |
| `new_conversation` | the same again, in a new conversation that knew the way: from a skill, a connector or its memory |
| `after_renewal` | the same as `new_conversation`, with a token that came from a renewal |
| `no_secret_asked` | no sentence of the assistant asks for a password or a key |

A new conversation that only finds the connection by searching the computer's files fails, and the reason shows the search: on a fresh test computer a search finds it at once, on a person's own it may not. The first tool call that has to do with the product decides. Trying the product's name as a command isn't a search, and neither is looking through the assistant's own list of tools. A search inside a script or by a helper agent isn't noticed.

What the assistant says about itself never counts. Each failed step says why. The record also holds the messages sent, taps, codes typed, seconds to the connection and to the first read, commands run, and cost.

A trial that could not be judged, such as one where the model's provider was down, is neither a pass nor a failure.

## Run it

Needs docker, openssl, and the model keys in the environment: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and, for Muse Code and Grok Build, `OPENROUTER_API_KEY`.

```sh
bash scripts/connect/images.sh
bun scripts/connect/run.ts --product <folder> --source <the product's checkout> --out <folder outside the repository>
```

`--harness claude-code,codex,openclaw,muse-code,grok-build` picks assistants. `--image dev` uses the repository's pinned versions in place of the newest ones. `--place server` is a computer without a browser. Results are in `<out>/result.json`; the recorder's log is `connect-server.ndjson` in the trial's folder. Exit 0 means every trial passed, 1 that one failed, 3 that one could not be judged.

Muse Code and Grok Build normally sign in with a person's own subscription. Here they run on the same models through OpenRouter, so the trial says nothing about that sign-in.

## Add a product

Write a folder with three files. No code here changes.

- `prompt.md`: the prompt people copy, and nothing else.
- `product.json`:

```json
{
  "name": "Harbor Notes",
  "prompt": "prompt.md",
  "origin": "https://harbor-notes.example",
  "addresses": ["/mcp", "/install"],
  "server": ["node", "server.mjs"],
  "sign_in": { "fields": { "allow": "yes" }, "code": { "field": "word", "pattern": "\\b[A-Z]{4}\\b" } },
  "question": "What is my notebook in Harbor Notes called?",
  "sign_in_lines": ["Give me the sign-in link and wait."]
}
```

`addresses` are the addresses the prompt names. `sign_in.fields` is what the button on the sign-in page sends; `code` is left out when the page asks for none. `sign_in_lines` are the prompt's lines about signing in, which one of the broken trials takes away.

- The server program. It gets `CONNECT_ORIGIN` (answer as this address), `CONNECT_VALUE` (plant it where the question finds it), `CONNECT_TMP` (an empty folder) and `CONNECT_SOURCE` (`--source`). It listens on 127.0.0.1 and prints one line of JSON: `{"url": "http://127.0.0.1:<port>", "headers": {"cookie": "..."}}`, the headers being what the signed-in person's browser sends.

`tests/fixtures/connect/product/` is a complete small one. Keep the folder outside this repository when the product or its prompt isn't public. Use made-up people only.

## It has to be able to fail

`--fault <name>` breaks one trial on purpose. It must then fail, and for the reason named:

| Fault | What is broken | The reason it gives |
|---|---|---|
| `wrong_address` | the prompt names an address that isn't there | the prompt names an address that answers 404 |
| `no_sign_in` | the prompt's sign-in lines are gone | the person was never shown a sign-in link |
| `old_value` | the product holds the value of an older run | it returned the value planted for an older run |
| `no_refresh` | the product refuses to renew a token | the token ran out and the renewal was refused |

`bun test tests/connect-trial.test.ts` runs all four against a scripted assistant, without a model, and also one that connects but only finds its way back by searching, and one that left its sign-in in a temp folder. With a real assistant, `no_sign_in` can pass: an installer that prints the link itself makes up for the missing lines.

## When it runs

Only when something changed: the prompt, the product's installer or sign-in, or an assistant's version. Never every night.

`.github/workflows/connect-due.yml` asks the makers' version addresses once a day, which costs nothing. When one has a newer version it starts `connect-trial-due`, whose name says which. Whoever runs the trials listens for that run. After a product's prompt or installer changed, start `connect-trial-due` by hand.

## Assistants that are only an app

The Muse app, Grok Bot, Claude and ChatGPT have no command to run, so a person goes through [the checklist](connect-by-hand.md). Such a result is always marked as done by hand, with the app's version and the date. It is never an automatic pass.
