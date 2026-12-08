# Earshot

A voice-first app framework for [Even Realities G2](https://www.evenrealities.com) glasses.

An Earshot app declares what it can do as **actions**. The menu, the touchpad and your voice all run those same actions. Hold the touchpad, say what you want, and a navigator picks the action and its target. Because the app's abilities are data, an agent can pilot it.

The example app in Even's simulator: its list of notes, a hold while Earshot listens, the question before an action that is marked as a risk, and the list after the tap.

| The app's list                                                                                        | Hold, and say "delete welcome"                                                                               |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| ![The glasses show a list of three notes, with the cursor on Welcome](docs/pictures/list.png)         | ![A card along the bottom says Listening, beside bars that rise with the voice](docs/pictures/listening.png) |
| **Earshot asks first**                                                                                | **Tap, and the note is gone**                                                                                |
| ![The card asks: Delete note: Welcome? Tap to confirm. Swipe: Keep as a note](docs/pictures/asks.png) | ![The list shows the two notes that are left](docs/pictures/done.png)                                        |

**Status: early.** Every slice below is built. The API will change until two apps run on it.

| Slice | What                                                                                                                                   | State |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 1     | Actions, the router, lifetimes, text, storage, the store check and the simulator driver                                                | here  |
| 2     | Glasses renderer and touch input; the brightness of the voice overlay is still to be tried on real glasses                             | here  |
| 3     | Hold to talk, and the agent stack with an offline navigator                                                                            | here  |
| 4     | Navigation by [Jev](https://typesafe.ai), with speech-to-text and compaction through OpenRouter, paid by the developer through a relay | here  |
| 5     | Listening for longer than a hold, with who spoke                                                                                       | here  |
| 6     | Live speech: words while they are said, through the relay                                                                              | here  |
| 8     | A log with no content of what Earshot and the app did, kept on the phone and shared through the relay when the wearer opts in          | here  |

The design is in [`docs/design.md`](docs/design.md).

## Install

Not on npm yet. Pin a tag from GitHub:

```sh
npm install github:jarekbird/earshot#v0.0.71
```

npm builds it as it installs. Earshot is built and tested on Node 24, and asks for that or later.

## Your first app

`example/` is a whole app that stands alone: a list of notes, a note to read, a screen of its own boxes, hold to talk and a screen that listens. Copy it out and make it yours.

```sh
git clone --depth 1 --branch v0.0.71 https://github.com/jarekbird/earshot
cp -r earshot/example my-app
cd my-app
npm install
npm start      # builds the app, serves it at http://127.0.0.1:5173 and rebuilds when you save
npm run sim    # in a second terminal: Even's simulator, on that address
```

- In the simulator, swipe to move, tap to open, double tap to go back. Even's menu holds the other actions.
- To try a voice command with no service at all, give the page the words it should hear: open `http://127.0.0.1:5173/#say=open voice|go back` in the simulator, hold, make any sound and let go. Each hold hears the next of those lines.
- `main.ts` is the app: its actions, its screens and what it does with the words. `app.json` is what the Even Hub reads; give it your own `package_id` and `name`. `package.json` has the version, which the build writes into the app.
- `npm run typecheck` checks the types, `npm run check` runs the store check below on what was built, and `npm run pack` makes the package for the Even Hub in `build/`, which Even's own `evenhub` command then creates the app from or uploads.
- For voice from a real service, run the relay below and build with its address: `EARSHOT_RELAY=https://relay.example.com npm run build`, and add `EARSHOT_RELAY_KEEPS_LOGS=1` when that relay keeps logs, so the example offers to share its log there, with `EARSHOT_RELAY_LOG_DAYS` set as on the relay so the example says how long it keeps them. `worker.ts` and `wrangler.toml` are that relay as a Cloudflare Worker.
- For alerts, build with the address of the alerts service and your app's id there: `EARSHOT_CLOUD=https://alerts.example.com EARSHOT_CLOUD_APP=app_... npm run build`. The home screen then has an Alerts action. To try its screen with no service, open `http://127.0.0.1:5173/#alerts=waiting|paired`: each check of the code gets the next of those states, and the last one for good.

## Actions

An action says what it does, when it does not apply, and what it could be aimed at.

```ts
import { action } from 'earshot'

const stop = action({
  id: 'stop',
  say: 'Stop',
  risk: 'voice',
  blocked: () => (thread.running ? null : 'Not running.'),
  run: () => thread.stop(),
})

const open = action({
  id: 'open',
  say: 'Open a thread',
  risk: 'safe',
  targets: () => threads.map(t => ({ id: t.id, say: t.title, value: t })),
  run: thread => show(thread),
})

await stop.run() // { done: false, why: 'blocked', say: 'Not running.' }
await open.run('t2') // { done: true }
```

What you hand Earshot is read as an answer: the fields of an action, a target and a screen, and what `blocked`, `targets`, `actions`, `context` and `view` return, may be read at any time and more than once while one command is handled, so let them say what is so and do your work in `run` and `enter`. Earshot holds its promises across what changes while it waits for the model or for a tap; it does not promise them for an answer that throws, or that changes your app as it is given.

A target is chosen by id and found again when the action runs. If it left in the meantime, the outcome is `{ done: false, why: 'gone' }` and nothing runs. Mark a target `private: true` to keep its name on the device once a model is choosing.

Every action says its `risk`: there is no default, and an action made without one is refused.

- `safe` runs at once, also when the navigator's model chose it from what was said. It is for what only moves the person around.
- `voice` runs at once from a touch, and asks "Tap to confirm" when words chose it.
- `confirm` asks either way.

Only a tap confirms. The model reads the names and the context your app gives it, and some of that text may have been written by someone else, so what changes anything should not run on the model's word alone.

## Screens and the router

A screen has an id, its own actions, and a lifetime that ends what it started.

```ts
import { Router } from 'earshot'

const router = new Router({ home: listScreen, actions: () => [pages, refresh] })
router.onChange(screen => draw(screen))

router.open({
  id: 'thread',
  actions: () => [stop],
  enter: life => life.own(subscribe(thread)),
})

router.actions() // stop, pages, refresh: the screen's, then the app's
await router.run('stop')
router.back() // false at home: time to exit
router.jump(page, thread) // from anywhere: the path under home is now page, then thread
```

The stack is the path from home to the screen on show, not a history, so going back always goes up to the parent. `open` adds a child of the current screen. `jump` replaces the path, and keeps the screens the new path shares with the old one. The shell runs an action of the app, and a rolling item picked from a screen that does not offer its action, as a jump: whatever they open starts from home.

## Lifetimes

A screen's lifetime ends when the screen leaves the stack, and takes with it everything started through it. A screen covered by another keeps running.

```ts
import type { Lifetime, Screen } from 'earshot'

const screen: Screen = {
  id: 'thread',
  enter: life => {
    life.own(subscribe(thread)) // any cleanup function
    life.interval(reload, 30_000) // also timeout; both return { cancel }
    life.listen(window, 'online', reconnect)
    void load(life)
  },
}

async function load(life: Lifetime) {
  const response = await fetch(url, { signal: life.signal })
  const thread = await life.guard(response.json())
  show(thread)
}
```

- `life.signal` aborts when the lifetime ends, for `fetch` and anything else that takes a signal.
- `life.guard(work)` gives the result of `work`, or rejects with `LifetimeEnded` if the lifetime ends first. Code after it never runs for a screen that is gone.
- `life.child()` is a shorter lifetime inside this one, for one task.
- When it ends, every cleanup runs, newest first, even if one throws. The failures are then thrown together as an `AggregateError`.

## Screens on the glasses

A screen says what to show with `view`. The shell draws the current screen and runs your actions from the touchpad.

```ts
import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { action, Glasses, Lifetime, list, Router, Shell, text } from 'earshot'

const open = action({
  id: 'open',
  say: 'Open note',
  risk: 'safe',
  targets: () => notes.map(note => ({ id: note.id, say: note.title, value: note })),
  run: note => router.open({ id: 'note', view: () => text({ title: note.title, body: note.body }) }),
})

const router: Router = new Router({
  home: { id: 'notes', actions: () => [open, refresh], view: () => list({ title: 'Notes', action: open }) },
})

const life = new Lifetime()
const glasses = new Glasses(life, await waitForEvenAppBridge())
const shell = new Shell(life, glasses, router)
```

- `list({ title, action, empty })` shows the targets of one action as lines of text. A swipe moves the cursor and a tap runs the action on that item. A tap counts only while the glasses show one whole frame with the cursor on that item: one that comes while the cursor's move, or any other redraw, is still being written to them is dropped. The same holds for a gesture a screen of boxes ties to an action.
- `text({ title, body })` shows text split into lines that fit. A swipe scrolls it two lines. With `end: true` it shows its last lines and goes on showing the last as the text grows, for a log or a transcript. A swipe up reads back, counted from the page the wearer is looking at (a swipe made before the last one is drawn goes on from that one, and text that came in the meantime is laid out after them), and the view holds that place while more comes at the end (a text that also loses lines at its start shifts under it); swiped back down to the end, it follows again. A page never holds more than the glasses take in one box: at the end the oldest lines give way, never the newest, and a swipe, or a spoken "scroll up", moves by no more than the page holds, so every line is reached.
- `boxes(boxes, { on, pictures })` places each box yourself. `on` says which action a tap, a swipe up and a swipe down run: `{ tap: open, up: older, down: { action: open, target: 'next' } }`. A screen gets no raw touches, so whatever touch can do, voice can do too. The other way round is yours where a gesture runs an action on one target only: voice is offered every target of that action, so give touch a way to each, with a gesture for the action as a whole or a cursor of your own. A screen with no `view` lists its actions.
- By voice, a long text scrolls a screenful ("scroll down"), a list's cursor moves ("move down") and "choose this one" runs the row it is on. The model is told which row that is, unless the row is private. Where that row is offered by its name as well, and the model is told the same of both and both ask as much before they run (the row by name of the list's very action is that same row, whatever it asks by now), the two are one choice: what the model gives "choose this one" counts for the row, so a vote split between them still runs it, and the candidates never hold both. They are two choices when the action that row's name reaches is another than the list's and has another label or hint, names the row otherwise or asks before it runs where the other does not, and when the row by name is a rolling item of another action. A vote that needed both runs the row on show, as a tap on it would; so does "choose this one" by itself. If something else is on show by the time the model answers (another row, another label or hint, another risk), or the row or its action says or asks something else at the moment it is run, the shell asks first; a row that is gone by then is said to be gone. On a list whose action you did not make with `action()` (a copy of one, or an object you built from the `Action` type), "choose this one" always asks first. A tap on "Tap to confirm" runs what the question named: if the row or its action says something else by the tap, it runs nothing and the shell says the action is unavailable (or gone, if the row left), so the wearer picks it again; this holds for an action made with `action()` and for one made by hand. A candidate that "choose this one" gave its vote to is that row as well. That is so on a list of your screen and on the shell's list of an action's targets. On its list of candidates and behind "More…" a row is not offered under that list's own action, so nothing is joined there.
- A list the shell made itself (the candidates, an action's targets, "More…") closes when a row of it is said by name, as it does at a tap on that row. "Go back" said there closes the list and goes no further. Anything else that is said runs and leaves the list open.
- A double tap goes up, to the screen the current one was opened from. From the home screen it asks Even to close the app.
- Even's menu lists the screen's and the app's other actions. Over ten, the rest go behind "More…". An action with targets asks which one in a list, or on the app's own screen when the action has `choose`. A target can carry its own `risk`, so only the targets that write ask first.
- An action that is blocked says why over the page, which dims for a few seconds. An action with `risk: 'confirm'` asks first, one with `risk: 'voice'` asks when words chose it, and only a tap confirms.
- Call `shell.redraw()` when what a screen shows has changed. `shell.notice(text)` says something over the page. While the touchpad is held it goes under "Listening" and not over it, and it gives way to the command at the release. A tap or a swipe while a notice shows only takes it away, since it covers rows; a double tap still goes up, and a pick from Even's menu still runs.
- `new Shell(life, glasses, router, { words })` lets you change Earshot's own few words.

## Hold to talk

Give the shell a transcriber and a hold on the touchpad becomes a voice command.

```ts
import { SayError, Shell, toWav } from 'earshot'

new Shell(life, glasses, router, {
  voice: {
    transcribe: async audio => {
      const response = await fetch(myServer, { method: 'POST', body: toWav(audio.pcm) })
      if (response.status === 401) throw new SayError('Set up voice on your phone')
      return response.text()
    },
    agents: [takeNote],
  },
})
```

- A hold opens the glasses' microphone and shows "Listening" with eight bars that rise with the voice. The microphone opens at the press, so no word is cut off, and "Listening" is drawn a moment after. If the glasses refuse that write, Earshot asks again; until it lands, the hold records with "Listening" not yet on show. The release of the touchpad that was held closes it, unless your app is listening too (below). A release that names another touchpad, or none when the hold named one, does not end it, unless something covered the hold, or the release names none while another touchpad is in doubt after a cover (below). A recording under half a second, or a silent one, is not sent anywhere.
- `transcribe` gets the sound as 16 kHz, 16-bit, one-channel PCM, and the turn's lifetime to end its request with, and gives back the words. Earshot opens no connection itself; where the sound goes is yours to decide. A transcriber that cannot transcribe gives back `null`: no model is asked, and the agents get the recording with no words.
- The words show over the page, and the navigator picks from what the app can do now: go back, go home, each action, and the items of the rolling set.
- When it is sure, the action runs, and one marked `confirm` still asks first. Mark an action `voice` to ask first only when the words chose it: a touch is the person's own act, the model's choice is a guess. A question is dropped when the screen changes before the tap. When it is unsure, the few candidates are listed to tap. When nothing fits, it says "No match". With `instead` (below), the person can turn the navigator's choice down and hand the words to your agents.
- One hold is one command. The navigator picks one action and one target, so "open the shopping list and delete it" is not carried out as two steps. Its pick is a guess, least sure among items whose names are much alike: give those items text that tells them apart (below), and mark an action that is costly to get wrong `voice` or `confirm`.
- `agents` get the words the navigator passes on, in order, with the recording (`audio`) and the turn's lifetime (`life`). An agent answers `{ kind: 'handled', say }`, `{ kind: 'notMine' }`, or with an action to run. What a handled turn says is shown also when the screen changed while it was decided: the agent may have gone to another screen itself, and Earshot cannot tell that from the app changing screens for a reason of its own.
- An agent that waits before it acts waits through `life`. A tap, swipe, double tap or pick from Even's menu while a command is being decided calls it off and does nothing else; a hold calls it off and listens again. While a notification or Even's menu covers the app, a tap, swipe or double tap calls nothing off: a double tap there may be the wearer dismissing the notification. Both end `life`.
- `model` is what the navigator asks. It gets the question, and the turn's lifetime to end its request with, and gives each option a chance. Over 0.7 the navigator is sure; under that it lists the options over 0.15. The default matches the words against the labels and calls no service. Words that are exactly one option's label, whatever their case and punctuation, are not put to the model at all: that option is chosen, so "Go back!" from speech-to-text is the command.
- To weigh the answer yourself, or to note what was decided, wrap the model. Each option names what it would run, `action` and `target` (the ids you gave them; the navigator's own two answers have a `role` and neither), so you need not read its words. `SURE_AT` is the 0.7, so your wrapper draws the line where the navigator does:

```ts
import { matchWords, SURE_AT, type NavigatorModel } from 'earshot'

const noted: NavigatorModel = {
  async choose(question, life) {
    const chances = await matchWords.choose(question, life)
    for (const option of question.options) {
      const counted = question.options.filter(other => other === option || other.same === option.id)
      const chance = counted.reduce((sum, other) => sum + (chances[other.id] ?? 0), 0)
      if (option.action && option.same === undefined && chance >= SURE_AT) console.log('runs', option.action, option.target)
    }
    return chances
  },
}
```

The navigator counts "choose this one" with the row it stands for only after your model has answered, so your model gives each of the two its own chance. The option that counts toward another names it in `same`, the other's `id`: add its chance to that one, as above, and your wrapper sees what the navigator will decide.

- A double tap calls a command off while it listens, and so does leaving the app. A phone's notification or Even's menu over the app is not leaving it: the hold records on to its release. The glasses may give a release made under them to them and not to the app, so such a hold is sent only at a release that names the touchpad its press named, and dropped at any other touch or at its longest length; a press that drops it starts a new hold. A hold whose press named no touchpad ends as the cover goes, as before. When the screen changes while it listens, the hold ends there: what was said is dropped, the shell lets go of the microphone for it and takes its "Listening" away at once, though the touchpad is still down. It listens again at the next press, not before. When the screen changed while it was decided, no action is run, no choice is offered and no further agent is asked; only what an agent that had already handled the words says is still shown. Either way Earshot takes away what it drew for the command and nothing else: a notice your app showed when it changed the screen stays for its time, so say there why the words led to nothing.
- `onListen` is called when a hold starts to listen: bind there what the words are for. `shell.busy` is true from then until the command is done. A hold with no release ends after a minute (`maxHoldMs`, a day at the most). No answer in forty-five seconds is given up on (`timeoutMs`), which ends the turn's lifetime; an answer that comes after that shows nothing.
- Throw `SayError` from a transcriber to say what went wrong in your own words.

### Listen for longer than a hold

An app can hear for as long as it likes: a screen that takes dictation, a meter, a phrase that wakes it.

```ts
import type { Screen } from 'earshot'

const screen: Screen = {
  id: 'meter',
  enter: life => {
    show(glasses.micOpen ? 'Listening' : 'Not hearing')
    life.own(glasses.listen(sound => meter.add(sound.pcm, sound.speaker)))
    life.own(glasses.onMic(open => show(open ? 'Listening' : 'Not hearing')))
  },
}
```

- `glasses.listen(hear)` opens the glasses' microphone with the first listener and closes it with the last. It returns the function that stops this one. That function gives a promise that is kept once the microphone has settled: closed, if this was the last listener. It is kept with `true`, or with `false` when the app was ending and the microphone would not close. `true` says Earshot's own calls have settled; it does not say nobody else in your app is listening or holding, which is yours to know. To hand over to a microphone of your own, stop every listener and wait for the last promise: after it, sound from yours is none of Earshot's business. The other way round, close your own microphone and wait for the SDK's answer before you call `listen`.
- Each `sound` is `{ pcm, speaker, gap }`: 16 kHz, 16-bit, one-channel PCM, and who the Even app says spoke: `self`, `other` or `unknown`. Even makes no promise about that guess. `gap` is true on the first sound a listener hears and on the first after a break in what it heard: a hold, or a microphone that was closed, opened or asked for again. Each listener gets its own copy, so what one does to a sound changes nothing for the others.
- A hold still works while you listen, and it has the microphone to itself: your listeners hear a sound exactly when no touchpad is held down. The shell does this. An app that draws everything itself and has no shell hears every sound, and its holds are its own to handle. That is so whenever they joined, whichever touchpads were pressed meanwhile, and also when the command was called off, did not open the microphone, or reached its longest length before the release. It is so with no voice set up, too. A voice command is never part of what you are listening to, and no listener can take it from the shell. A hold whose recording is over no longer asks for the microphone, so with nothing else listening it closes. If no release comes for a touchpad, it counts as let go after twice the longest hold, when the app is left, or when Even's menu or a phone's notification goes away while no hold records. The touchpad of a hold that one of them covered counts as let go only at a release or a new press that names it, twice the longest hold after one of them last reached a hold of it, when one of them goes away while no hold records, or when the app is left: a tap does not say where it was made.
- Capture stops without a word when the phone suspends the app. So when no sound has arrived for three seconds, Earshot takes the microphone for closed and asks for it again. `reopenAfterMs` sets another time, from half a second to a day, or `false` for none. The microphone is one for all listeners, so the shortest time among them counts, and `false` adds none. Silence never makes Earshot ask again during a hold, whatever the listeners said. A hold asks for the microphone once as it starts to record, open or not, so a hold right after the phone suspended the app still hears.
- `glasses.micOpen` says whether Earshot takes the microphone for open now: from the moment it opened or sound arrived, until the sound stops arriving or the microphone is closed. `glasses.onMic(told)` is told each time that changes, in the order it happened, and `false` once more each time the microphone refuses to open while something wants it and no sound came since it was asked for: an open refused after the last hold or listener that wanted it went is told only when the microphone was taken for open. `false` means Earshot is not hearing; it does not mean the glasses' microphone is closed. For that, wait for the promise of the function that stopped your last listener.
- `glasses.micLeftOn` says that the glasses' microphone may still be on though nothing listens: Earshot asked the glasses to close it and the call failed. It holds from the failed close until a close goes through, or until a listener or a hold wants the microphone again, and it stays if the app ended and every close failed. `glasses.onMicLeftOn(told)` is told each time it changes. This is the one way to learn of a close that failed after a hold, which the shell opens and closes for you. Earshot shows nothing of its own for it: say it where your user will see it.
- A microphone that refuses to open is asked again after half a second, then one, two and four, and so is a close that fails to go through. An open asked for before a hold wanted the microphone, and refused after it did, is asked again at once, for that hold, while it still wants the microphone. Earshot makes one such call at a time, so a close on its way is answered before the next listener's open is asked. A close that fails as the app ends is still asked again, five times in all. A close counts as done when the Even app answers it, whatever it answers: Even's simulator answers `false` to a close that worked.
- A listener that throws does not stop the others or the microphone, and a listener of the touchpad (`onInput`) that throws does not keep the shell from taking a hold. Earshot reports that a listener threw, and not what, since the error may carry what was heard: to the page's own error reporting (`reportError`), or to the console where there is none. The same goes for a listener that is an `async` function and fails later. Catch in your own listener what you want to see.
- `listen` is for the glasses' microphone. An app that opens the phone's microphone through the SDK itself also reads that sound from the SDK.
- Where the sound goes is yours to decide, as with a hold: Earshot sends it nowhere.

### Live speech

Words while they are said, for an app that listens: captions, dictation, a transcript.

```ts
import { scriptedLive, type LiveSpeech, type Screen } from 'earshot'

const speech: LiveSpeech = scriptedLive(['good morning', 'how are you'])
const screen: Screen = {
  id: 'captions',
  enter: life => {
    const hear = speech.start(life, turn => show(turn.id, turn.speaker, turn.words, turn.final))
    life.own(glasses.listen(hear))
  },
}
```

- A `LiveSpeech` takes sound and gives turns. `start(life, heard)` returns the function to hand each `sound` to, and stops with the lifetime.
- A turn is `{ id, words, final, cut, speaker }`. It is told again as it grows, with the same `id`, and once more with `final: true`. `cut` is true on a final turn that ended because the sound or the line stopped, not because the speaker did: its words may be half a sentence. `speaker` is who spoke most of it: `self`, `other` or `unknown`.
- Once the lifetime has ended nothing more is told, not even a last final turn: keep what you were told.
- `scriptedLive(lines)` is the stand-in for tests and demos: it calls no service. Each `start` says the lines from the first, a word at a time as sound comes in, one word for each 300 ms of it. It ends a turn at a break in the sound, counts nothing from before the break towards the next word, names as speaker whoever spoke most of the turn's sound, and tells your listener only after it has taken the sound in, all as the real transport does. Once its last line is said it takes no more sound.

For real words, `fluxLive` sends the sound through your relay (below) to Deepgram's Flux, a model that hears where a turn ends:

```ts
import { fluxLive } from 'earshot'

const speech = fluxLive({ host: 'https://relay.example.com', secret })
const hear = speech.start(life, showTurn, state => showWhetherWordsCome(state))
```

- `secret` is required: no live relay answers without one.
- `host` is your relay, the same one as for a hold, named with `https` and by its address alone: no query, no fragment, no name or password. The line is opened where the checked address says. Live speech reaches it over a WebSocket, so list it in your `app.json` whitelist a second time, as `wss://…`. `secret` is the relay's secret (below). It is not a key to put in your build or in an address, where anyone can read it: have the user type it once, on the phone.
- The third argument is told `down` when the line to the relay is lost, `on` when it is back and `refused` when the relay will not have this app: a wrong secret, or a model you did not list. Nothing is told while all is well.
- It opens the line at the first sound and closes it when no sound has come for ten seconds and it holds none: while it still holds sound it could not send, it goes on trying, and held sound that goes out late gets the ten seconds anew. After a drop it tries again, after half a second and then longer, up to eight. It keeps the last ten seconds of sound it could not send, and sends them first, however long the line was away. An app for which late words are worse than none sets `staleMs`: sound held longer than that is not sent.
- A break in the sound (`sound.gap`: a hold took the microphone, or the phone suspended the app) ends the turn that was growing as `cut`, and what follows goes on a new line, so Flux cannot join words across the break. The transport learns of a break from the first sound after it: sound it still holds then from before the break, because the line was away, is let go, and sound that went out during the break went out on the line the break closes. `scriptedLive` cuts there too.
- While the line is up, sound goes out as it comes, whatever its length. The ten seconds are only for sound that cannot be sent yet.
- Your listener is told of a turn or a change only after the transport has settled it, so it may feed sound or end the lifetime from there. The turn it is handed is its own to keep or change.
- Sound the transport holds is a copy, a Node `Buffer` included: reuse your buffer as you like. A piece with no sound in it opens nothing and keeps nothing awake.
- With `staleMs` set, the age of held sound is told by a clock that cannot go back, and every held piece is checked against one reading of it.
- If your listener throws, or answers with a promise that fails, only a fixed sentence is reported, never the words it was handed. The same goes for the stand-in.
- Ending the lifetime closes the line. Sound the browser had already taken for that line may still go out before it closes: a page cannot take it back.
- A turn that was still growing when the line dropped, or when the sound stopped, is told once more as final and `cut`, with the words it had. The transport numbers the turns it tells itself, one by one and on across lines. Within a line it takes the service's turns in the service's order: a message about a turn before the newest of that line is not taken. Two things are promised about the service's numbers: a service that counts its turns from 0, one by one, as Flux does, has every turn told as its words change and when it ends, under one id (a message that changes nothing is not told again, and one with no words is not a turn's end: a turn that ends with none is told as `cut` when the next begins); and no number it sends can keep the turns of a later line from being told. (A turn numbered more than 2^32 ahead of the newest of its line is not told.) What else a service that sends numbers gone wild gets is not promised.
- `speaker` is whoever the glasses said was speaking for most of the stretch of sound the turn was made from.

### What the navigator is offered

One question, with everything the user could mean:

```ts
import { action, Rolling, Shell } from 'earshot'

const open = action({ id: 'open', say: 'Open thread', risk: 'safe', hint: 'Shows one conversation', targets, run })

const rolling = new Rolling(life, { compact })
rolling.add(open, thread.id, thread.latestText)

new Shell(life, glasses, router, { voice: { transcribe, rolling, agents: [send], otherwise: 'A message to send' } })
```

- **Always:** going back, going home, "none of these", and every action of the screen and the app. An action with targets is offered with each of them ("Snooze: Until tomorrow"), so a list of further choices is said in one sentence; the action alone is then offered as "Snooze (show the list)", so the model does not take it for one of the choices. A `private` target is not offered and stays for touch. Going back and going home are actions of the router, with the ids `back` and `home`. They are in Even's menu too, and an app replaces one by declaring an action with its id.
- **The rolling set:** items the app adds, each an action on one of its targets, newest first. Adding one again makes it the newest. It holds 255 less the options above, and the oldest leaves. It belongs to the app, so an item can be picked from any screen. A `private` target never enters it.
- **`otherwise`** names what your other agents take. The navigator offers it only when there is another agent, and picking it passes the words on.
- **`instead`** names the same thing for the person, in a few words: "Keep as a note". With it, the person can turn the navigator's choice down. A question it raises ("Delete note: Milk? Tap to confirm") gains the line "Swipe: Keep as a note", and its list of candidates gains that as the last row. A swipe either way, or that row, hands the same words to your agents, and what the navigator chose does not run. It is read when the question is asked, so it can name what these words were for. Without it, or with no agent, nothing is offered and a swipe drops the question as before. Like the confirming tap, the swipe has no spoken form: a hold calls the question off and listens anew. A choice that needs no tap has already run: there is nothing to turn down.
- **Context,** all optional: a `hint` on an action, `context()` on a screen for what is on it now, and text with a rolling item that tells it from the others. A choice or a rolling item with no text of its own is offered with its action's `hint`, on whichever screen. So word a hint for every target of its action: one that describes most of them ("Shows a recipe and its steps") is put to the model for the odd one too. Text of its own for the odd one is no sure cure. Earshot's transport hands the model each text as a description of the item, and tells it that a description counts as asking for the item, so a text that names a kind of thing the user says for other items (a person, a date) draws those turns to it. An app that measured the real model found exactly that. Word a text as what the item is, without the nouns of its neighbours' names, and measure.
- Context can be any length. Over 1,200 characters an item, Earshot asks `compact(text, limit)` for a shorter one in the background and uses the last characters until it is back, or if it fails. Text that is still changing is compacted once it has been still for five seconds. Without `compact`, the last characters are used.
- A whole question carries at most 240,000 characters. Past that, the oldest rolling items send their name only.

### Jev, through OpenRouter

Earshot ships the three transports for [OpenRouter](https://openrouter.ai): speech-to-text, Jev as the navigator's model, and compaction. The developer pays for them, not the user: nobody signs in, and a user just holds and speaks.

```ts
import { openRouter, Rolling, Shell } from 'earshot'

const service = openRouter({ host: 'https://relay.example.com' })
const rolling = new Rolling(life, { compact: service.compact })
new Shell(life, glasses, router, { voice: { transcribe: service.transcribe, model: service.model, rolling } })
```

- `host` is your relay (below), not OpenRouter. List it in your `app.json` whitelist, with the `g2-microphone` permission. Earshot holds no address of its own.
- `secret` is for a relay that has one (below): `openRouter({ host, secret })` says it with each of the three calls, in the body, where the relay takes it out again. Such a relay is named by its address alone, with `https` (plain only on this device, and only where the call goes straight to it: on Node, a proxy set for all requests would carry it off the machine unless `NO_PROXY` names the address): no query, no fragment, no name or password, or `openRouter` throws. The calls go to the address that was checked and follow it to no other (a redirect is answered with "No connection"): the secret must not travel in the clear, or on to another host. An error of such a call carries the `status` when the relay answered with one the app may see (a redirect a web view hides has none), and never a `cause`: what failed may hold the body that was sent. Ship no secret in your app's code; ask the person for it, as the example's page does (its field takes one line, so a secret with a line break in it cannot be typed there).
- A recording has thirty seconds to come back as words, a question twelve; both fit in the forty-five the shell gives a command. `service.transcribe` and `service.model` end their requests with the turn's lifetime, so a command that is called off stops asking.
- A lost connection, too many requests and a busy service each say so in a few words. When the relay is refused, out of credit or not set up the glasses say "Voice is off for now". After any but the first of those Earshot holds back for thirty seconds. For your log, each error carries what it knows: a `SayError` or `RelayError` has the `status` the relay answered with, and, for a call that carried no secret, its `cause` is what kept the call from being made or read.
- `models: { speech, decide, compact }` and `language` change the defaults: `openai/whisper-large-v3-turbo`, `typesafe/jev-1.14` and `mistralai/mistral-nemo`.
- Tried live on 20 November 2026: Jev answered in about 0.2 seconds, picked the wanted option on 12 of 12 test phrases, and 24 questions cost $0.0006. Through the relay as a Cloudflare Worker, a question took about 0.35 seconds end to end, and eleven seconds of speech became the right words in 1.7 seconds.

### The relay

A glasses app is web files on the user's phone, and anyone can read a key out of them. So your OpenRouter key stays on a small server of yours, the relay, and the app calls that. Earshot ships it: one function that takes a request and gives a response.

On Node 24 or later, on any host that keeps a process running:

```sh
EARSHOT_RELAY_KEY=sk-or-... EARSHOT_RELAY_UPSTREAM=https://openrouter.ai npx earshot-relay
```

It listens on `PORT` (8787 unless set) and on `HOST` when set. `EARSHOT_RELAY_MODELS` is a comma-separated list when your app uses other models than the defaults. `EARSHOT_RELAY_CALLS` is a comma-separated list of the calls your app makes, of `speech`, `decide` and `compact`, when it does not make all three: the relay then refuses the others before it reads them. `EARSHOT_RELAY_SECRET` (`SECRET` on a Worker) is a secret of your own making that your app must then say with every call; without it the relay answers anyone who finds its address (more below). Put it behind HTTPS: the Even app loads your page over HTTPS and will not call a plain HTTP address.

As a Cloudflare Worker, or on anything else that speaks web requests:

```ts
import { notSetUp, pruneLogs, relay, relayOptions } from 'earshot/relay'

const optionsOf = (env: Env) =>
  relayOptions({
    key: env.OPENROUTER_KEY,
    upstream: env.UPSTREAM,
    models: env.MODELS,
    liveUpstream: env.LIVE_UPSTREAM,
    liveKey: env.LIVE_KEY,
    liveModels: env.LIVE_MODELS,
    secret: env.SECRET,
    calls: env.CALLS,
    logs: bucketLogs(env.LOGS, env.LOG_COUNTS),
    logDays: env.LOG_DAYS,
  })

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    try {
      return relay(optionsOf(env), sockets)(request)
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'The settings make no relay.')
      return notSetUp(request)
    }
  },
  scheduled(_: unknown, env: Env): Promise<void> {
    return pruneLogs(optionsOf(env))
  },
}
```

`relayOptions` names every setting a host passes, set or not, so a host cannot leave one out. `Env` is those settings as your Worker has them, `sockets` is how a Worker takes and opens a WebSocket, for live speech, and `bucketLogs` is where it keeps logs (below): copy them from `example/worker.ts`, which is this Worker, with the class `LogCounts` it exports. A relay without live speech needs no `sockets`, and what `relay` gives back takes one request, as it always did. `MODELS` is the same comma-separated list as `EARSHOT_RELAY_MODELS`, and `CALLS` the same as `EARSHOT_RELAY_CALLS`. The two are one server: what the Node server does the Worker does. With settings that make no relay (no key, an upstream not named with `https`, a call it does not know) the Node server does not start and says why. A Worker cannot refuse to start, so it catches that: it writes why to its own log, and `notSetUp` answers every request with 501 and the browser's first check as a relay does, so your app's page can read the status. Earshot's own transport takes 501 as it takes a relay that is refused: the glasses say "Voice is off for now", not that a service is busy. Left uncaught, the page would see only a failed connection.

`serve` from `earshot/relay/node` starts the same Node server from your own code. Closing that server tells its live callers it is going (1001) and lets go of their upstreams at once. A caller who does not answer a goodbye is let go of a second later. A WebSocket on a path of your own stays yours: add your `upgrade` listener to the server it returns, and have it look at the path before it takes the upgrade, since with live speech on both listeners hear every upgrade (`ws` with `noServer` and `handleUpgrade` for your path; its `{ server, path }` form answers 400 on every other path, the relay's included). With no live speech set, the server takes no WebSocket at all. It can be closed and set listening again.

For live speech the relay needs three more settings. It can also run with these alone, and then it forwards none of the three calls. The example's `wrangler.toml` sets `UPSTREAM` for the three calls: take that line out for a Worker with live speech alone, or the relay expects the key of the three calls too and does not start without it.

| Node                          | Worker          | What                                                                                                        |
| ----------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------- |
| `EARSHOT_RELAY_LIVE_UPSTREAM` | `LIVE_UPSTREAM` | The `wss` address of your Cloudflare AI Gateway's Workers AI path, with no query                            |
| `EARSHOT_RELAY_LIVE_KEY`      | `LIVE_KEY`      | A Cloudflare token that may run requests through that gateway                                               |
| `EARSHOT_RELAY_SECRET`        | `SECRET`        | The relay's one secret, required for live speech: at least 16 characters, at most 1,024 as JSON writes them |
| `EARSHOT_RELAY_LIVE_MODELS`   | `LIVE_MODELS`   | A comma-separated list, when your app uses another model than `@cf/deepgram/flux`                           |

A relay has one secret. Once it is set, with live speech or without, the three calls ask for it too: a call that does not say it is answered 401 before its model is looked at and before anything is forwarded. A call the relay does not forward at all (one you did not name in `EARSHOT_RELAY_CALLS`) is answered 404 first, to anyone, before anything of it is read. At a voice command the glasses then say "Voice is off for now"; a shortening that is refused leaves the longer text as it was. Either refusal holds the caller's next calls back for thirty seconds, a voice command's too. A secret that is too short or too long makes no relay. For a relay that asks for none, leave the setting unset or empty (`EARSHOT_RELAY_SECRET`, `SECRET`, and so `relayOptions`); in options you write by hand, leave `secret` out. Hand-written options with live speech give the secret as `live.secret`, as before; a `secret` beside it, if you give one, must be the same. Anything else that is not a fitting secret makes no relay, an empty `secret` in hand-written options too. The secret is part of the call's body, so it counts toward the four megabytes (`maxBytes`) a call may have. Whatever stands in front of your relay (a proxy, a gateway, a log of requests) sees that body too: have it keep no request bodies, as you turn the gateway's logs off for sound.

With no upstream for it the relay has no live path. With one, no relay is made without the key and the secret, whichever way it is started. An upstream is named with `https` (`wss` for live speech), so that no key travels in the clear; one on the same machine may be plain, named `localhost`, `[::1]` or an address in 127 (`[::ffff:127.0.0.1]` too) and no other way. Turn the gateway's logs off: they are on for a new gateway, and they would keep what was said.

To keep the logs wearers share with you (Log, above), give the relay a place for them. It can run with this alone, and then its one call is `logs`.

| Node                     | Worker                  | What                                                                                                                 |
| ------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `EARSHOT_RELAY_LOGS`     | `LOGS` and `LOG_COUNTS` | A folder for the logs. On a Worker, an R2 bucket and a Durable Object of the class `LogCounts` for each day's counts |
| `EARSHOT_RELAY_LOG_DAYS` | `LOG_DAYS`              | How many days a batch is kept, today counted as one, and one more: 30 unless set. A whole number from 1 to 36,500    |

The example's `wrangler.toml` binds both for the Worker, and runs its `scheduled` every hour. Create the bucket it names before you deploy (`npx wrangler r2 bucket create earshot-example-logs`), or take those lines out for a Worker that keeps no logs. A Worker with one of the two and not the other makes no relay. `earshot-logs` reads either place (Reading the logs, below).

- The app's `relayLogs` posts to `/v1/logs/<install>` a JSON object, `{ secret, events }`, the secret only when the relay has one. The relay reads it whole or not at all: UTF-8 text, at most 64 KiB and 1,000 events, each with exactly the fields of an event, of the right types, its time within four days back and a day ahead. Anything else refuses the whole batch, and nothing of it is kept.
- It keeps each batch as JSON lines at `d/<day>/<install>/<time>-<nonce>.jsonl` in the folder or the bucket, the day in UTC. Each event is written again by the relay, one line each, so a batch cannot hold anything an event does not.
- It answers with a status alone: 204 kept, 400 not a batch it keeps, 401 without the secret, 404 when it keeps no logs (or `EARSHOT_RELAY_CALLS` does not name `logs`), 413 over 64 KiB, 429 past a cap, 500 when the folder or bucket failed. Nothing reads logs back through the relay.
- Each UTC day it takes at most 600 batches and 8 MiB from one install, and 5,000 batches and 50 MiB from all of them; past that, 429 until the next day. That is the most a stranger who finds the relay can make you keep. The Node server counts in memory, so a restart starts the day's counts again; a Worker counts in its Durable Object.
- It deletes the days older than it keeps, from the folder or the bucket: at the first batch of each day, and also when no batch comes. The Node server does it as it starts and every hour; a Worker does it in `scheduled` (`pruneLogs` with the relay's options), which its cron trigger runs, as the example's runs every hour.

What the relay does:

- It forwards only Earshot's three calls, only for the models you list, and only the fields Earshot sends. It is not a general key for anyone who finds its address.
- It forwards only the calls you name, when you name any: `speech` (speech-to-text), `decide` (the navigator's model) and `compact` (shortening). `logs` names its own call, above. A model can answer more than one kind of call, so the list of models alone does not keep an app that only asks for decisions from paying for speech. No relay is made with a name it does not know. Live speech has its own settings, below, and is not one of these.
- It refuses a request over four megabytes (`maxBytes`), and answers the cross-origin check a web view makes first.
- It adds your key on the way out, follows the upstream to no other address, and passes back only the answer. A secret a call said stays at the relay.
- When the upstream refuses or fails, the relay answers with the upstream's status and none of its words: an upstream may quote the request in its error, and the request holds what the user said. Earshot tells the errors apart by their status alone.
- It waits ten seconds for a question or a shortening and twenty-eight for speech, just under what Earshot waits for each, so a slow upstream comes back as the relay's own answer.

- For live speech it takes one WebSocket at `/api/v1/live`. The caller's first message must carry the secret and a model you list, within three seconds; then sound goes up and words come back. Sound sent before the upstream has opened goes nowhere: a caller waits for the upstream's first message (Flux says `Connected`), as `fluxLive` does. Text the caller sends after that goes nowhere, and any message over 64 kilobytes ends the line. It gives the upstream five seconds to open, follows it to no other address, lets go of it when the caller leaves, and ends the line if the upstream sends a message over 64 kilobytes, text or sound. On Node it stops passing to a side that has stopped taking, at a mebibyte queued; a Worker cannot see its queue, and its runtime's memory limit is the bound there. It asks Deepgram to keep every line's sound out of its model-improvement programme (`mip_opt_out`), whatever the caller asks.

What it does not do: tell one user from another. Without a secret, anyone who finds the address can spend your credit on the three calls; with one, anyone who holds it can. Either way **set a spending limit on the key at OpenRouter**, for example a few dollars a month. That limit is the most a stranger can cost you; when it is reached, voice is off for everyone until it resets. Live speech is billed by the minute and Cloudflare offers no such limit, which is why a line opens only with the secret. The relay does not yet count the minutes: whoever holds the secret can use as many as they like.

### Draw it yourself

Under the shell, `Glasses` draws frames of text boxes and tells you what the user did. It is the only part of Earshot that talks to Even's SDK, which your app installs.

```ts
import { LINE_HEIGHT, SCREEN_WIDTH } from 'earshot'

glasses.draw({
  boxes: [
    { id: 'title', x: 0, y: 0, w: SCREEN_WIDTH, h: LINE_HEIGHT, text: 'Threads' },
    { id: 'body', x: 0, y: LINE_HEIGHT, w: SCREEN_WIDTH, h: 200, text: 'One\nTwo', brightness: 2 },
  ],
  menu: [{ id: 1, name: 'Refresh' }],
})
glasses.overlay('Listening') // dims the page and draws a card over its bottom; null takes it away
glasses.onInput(input => {
  if (input.kind === 'double') void glasses.leave()
})
```

- Draw as often as you like. One draw is sent at a time, and only the newest frame waits.
- A change of text or brightness is updated in place, without a flicker. The page is rebuilt only when a box is added, removed, moved, resized or renamed, or the menu changes, and never more than about three times a second.
- A draw the glasses refuse is tried again, after half a second, then one, two and four.
- `input.kind` is `tap`, `double`, `up`, `down`, `hold`, `release`, `menu`, `foreground`, `background` or `exit`. A hold says where it was pressed: `right`, `left` or `ring`. A gesture the SDK does not know is no input, and neither is an event whose parts name different gestures, a hold or release whose parts name different touchpads or a touchpad it cannot read, nor one that says more than Earshot will read through: nothing is taken for a tap. A pick from the menu whose item the SDK could not read is no input either.
- An app gets seven text boxes. Earshot keeps one behind them for input, and draws its overlay there, as a rounded card along the bottom; while it shows, a box of yours keeps only the lines above the card. Text over 999 bytes in a box is cut, with an ellipsis.
- A frame can carry up to four `pictures`, each `{ id, x, y, w, h, key, data }`, from 20 to 288 wide and 20 to 144 high. A picture is sent again only when its `key` changes.
- `draw` returns the frame's number, and `shown` is the number of the newest frame on the glasses. Pass `watch` in the options to be told of each frame when it is asked for, its begin and end, each call to the glasses with its answer and time, each retry, and each time a frame has to wait: for your own log.
- No rebuild starts while the microphone opens, because the Even app answers one call at a time. If your app makes a call of its own that must not wait behind a rebuild, such as opening the phone's microphone through the SDK, pass that promise to `holdRebuilds`.
- `brightness` runs from 0 to 4, and 4 is the default.
- Even reports `foreground` when its menu or a phone's notification opens over the app and `background` when it closes, so Earshot keeps drawing through both. So the glasses are in front, covered or left: in front, a `background` is leaving the app; covered, it is the cover going; left, a `foreground` is coming back. An `exit` is leaving for good.

### Test without the glasses

```ts
import { Glasses, Shell } from 'earshot'
import { fakeBridge } from 'earshot/testing'
import { expect, vi } from 'vitest'

const fake = fakeBridge()
const glasses = new Glasses(life, fake.bridge)
new Shell(life, glasses, router)
await vi.advanceTimersByTimeAsync(0)
expect(fake.lines()).toEqual(['Notes', '> First note', 'Second note'])
fake.down() // also tap, double, up, hold, release, foreground, background, exit
fake.pick('Refresh') // an item of Even's menu
fake.sound(pcm) // what the microphone hears, between a hold and a release
fake.sound(pcm, 'other') // the same, with who the Even app says spoke
```

The stand-in refuses what Even's simulator refuses: a ninth text box, text of 1,000 bytes, a second page. `fake.refuse('rebuild', 2)` makes it refuse on request, and `fake.refuse('mic close', 2)` makes two closes of the microphone fail.

## Text for the glasses

The glasses have one font, with letters of different widths. These measure with Even's own numbers for it ([`@evenrealities/pretext`](https://www.npmjs.com/package/@evenrealities/pretext)), so text fits before it is drawn.

```ts
import { cleanText, fitText, LIST_ROW_WIDTH, oneLine, textWidth, wrapText } from 'earshot'

fitText(oneLine(thread.title), 400) // one line, cut to 400 pixels with an ellipsis
wrapText(cleanText(message.text), 560) // the lines, none wider than 560 pixels
textWidth('14:30') // pixels
fitText(oneLine(thread.title), LIST_ROW_WIDTH - textWidth(' 14:30')) + ' 14:30' // a row of a list that keeps its end whole
```

- `cleanText` swaps a backtick and a tab for what the font can draw, makes line ends the same and removes characters that draw nothing. `oneLine` does that and puts the text on one line.
- `fitText` and `wrapText` measure and cut; they do not clean. Give `fitText` one line.
- `wrapText` breaks where the glasses break: after a space, a hyphen, or a Chinese, Japanese or Korean character, and inside a word only when the word is wider than the line. The glasses do not break its lines again. It keeps the spaces that start a paragraph.
- A character the font cannot draw leaves a 4 pixel gap on the glasses. `hasGlyph(char)` says whether the font draws it.
- Take the container's padding and border off the width first.
- `LIST_ROW_WIDTH` is how wide a row of a `list` view is. A target whose `say` is no wider is shown whole, and a wider one is cut at its end with an ellipsis. To keep the end and cut the start of a row, fit the start yourself, as above.

The numbers match the Even Hub simulator to the pixel. Check a tight layout on real glasses.

## Storage

What an app remembers between launches: a pairing, a token, a cache. Earshot saves each value in two places, the Even app's storage and the web view's, because either can lose its copy. The web view's can be lost at every launch: an installed Even Hub app has been reported to start each launch with its web storage empty, as if at a new address. So keep nothing that must last in `localStorage`, `sessionStorage` or `indexedDB` alone; keep it in a store with the Even app's storage.

```ts
import { createStore, evenPlace, memoryPlace, webPlace, type Place } from 'earshot'

const store = createStore([evenPlace(bridge), webPlace()])

await store.set('pairing', JSON.stringify(pairing))
const text = await store.get('pairing') // null when nothing is saved
await store.remove('pairing')

const forTests = createStore([memoryPlace()])

const synced = {
  lasts: 'launches',
  read: key => readFromMyServer(key), // null when nothing is kept; rejects when it cannot tell
  write: (key, text) => writeToMyServer(key, text), // resolves only once the server has kept it
} satisfies Place
const withMine = createStore([synced, webPlace()]) // for what may go to your server, not for a secret
```

- A read gives the newest copy among the places that answer and repairs a place that fell behind, so an old value does not come back after a save or a remove that reached only one place. While the place that took the change cannot be read, a read gives the other's older copy. And if the web view's storage did not take a removal and the Even app's storage then loses its own copy of it, the old value is the newest one left: a read gives it and puts it back.
- `set` and `remove` reject with `StoreError` when no place that lasts across launches said it stored the change (in a store of test places alone, when no place did). The web view's storage is then not written either. A rejection means the change was not confirmed, not that it is certainly absent: a place that kept it and then failed to say so still holds it. `get` rejects with `StoreError` when no place could be read, which is not the same as nothing saved.
- Changes to one key land in the order they were made.
- Text an app saved under the same key before it used Earshot is read as it is.
- A place is `{ read, write }`, so an app can add its own. A store's first place lasts across launches: the Even app's (`evenPlace`), or one of your own that says so with `lasts: 'launches'`. `memoryPlace` says `lasts: 'tests'`. A store whose first place does not last is refused, by the types and when it is made, so declare a place of your own with `satisfies Place`, as above: typed `: Place` it no longer says that it lasts. The store takes a place at its word: `write` resolves only once what it writes to has really kept the text (a server's error is a rejection), and `read` rejects when it cannot tell what is kept. Every place of a store gets every value of it, also on a read, which copies a value to a place that lacks it: keep a secret in a store whose places are all on the device. Between two copies saved before the app used Earshot, the first place's wins. A place that throws is taken as one that failed.

## Log

A record of what happened on the glasses, for when a wearer says something went wrong: what was drawn and how long it took, which inputs came, what a hold heard and what the navigator made of it, and what your app's own work did. Earshot logs its part itself; your app adds its events to the same timeline. Nothing in it is content: no words, labels, targets or text on the glasses.

```ts
import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { createLog, errorFields, failureFields, Glasses, kind } from 'earshot'

const kinds = {
  'sync.pull': kind({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { ms: 'number', outcome: ['ok', 'failed'], 'items?': { each: 'number' }, ...failureFields },
  }),
  'sync.tick': kind({ level: 'info', detail: true, fields: { waiting: 'number' } }),
}
const bridge = await waitForEvenAppBridge()
const log = createLog({ version: '1.4.0', storage: bridge, kinds, actions: ['open', 'delete'], preset: 'production' }) // 'development' in a dev build, 'test' in the simulator's
const glasses = new Glasses(life, bridge, { log })

log.add('sync.pull', { ms: 240, outcome: 'ok' })
log.add('sync.pull', { ms: 3_000, outcome: 'failed', ...errorFields(error) })
log.changed('server', 'sync.tick', { waiting: 3 }) // only when it differs from the last one
log.capped('pulls', { max: 10, windowMs: 10_000 }, 'sync.pull', { ms: 40, outcome: 'ok' })
```

- **A kind's fields are a schema**, and the types of `add` come from it. A field is `'number'`, `'boolean'`, `'text'`, a list of words (`['ok', 'failed']`), `{ each: … }` for a list, or fields of its own, three deep at most; a name ending in `?` may be left out. There is no field that takes any object, and no map, whose keys could be anything. When an event is logged, each value is checked against its field and anything else is left out, so an object that holds more, however it was typed, gives nothing more; `text` must be passed through `scrub` or `errorFields` (the types say so) and is scrubbed again. An event over 4,000 characters is left out, and `log.large` says which kind. The log keeps its own frozen copy of each event, from this launch or an earlier one. A kind made without `kind()` does not compile. `errorFields` keeps an error's name and the words of its message that are not quoted, so use it only for errors whose names and messages you know; Earshot's own events give an error's name only when it is one of a fixed list (`TypeError`, `AbortError`, `RelayError` and the like), `other` otherwise, and its status.
- **A kind says its level**, `info`, `warn` or `error`, by itself or from its fields; a call never picks one. A kind's group is the word before its first dot, and an app's kinds cannot use Earshot's groups: `app`, `net`, `glasses`, `voice` and `log`.
- **Presets.** `test` keeps the log in memory and writes each event to the console as `[earshot log] {…}`, which `earshot/sim` reads back; it never shares. `development` keeps every event in the Even app's storage. `production`, the default, keeps the slow and the failed in full and counts the rest: a kind marked `detail` (a quick text update, each input) is counted every ten minutes as `log.counts` instead, and `capped` caps. Set a group to `detail`, `summary` or `off` with `groups`, and how much is kept with `maxEvents` (8,000) and `maxDays` (3). `maxEvents` is a whole number from 1 whose ring fits 10,000 segments (up to about 2.6 million events), and `maxDays` a number above 0; `createLog` throws a `RangeError` for anything else.
- **It is kept in the Even app's storage, and only there**, so the log leaves the phone only when the wearer shares it, whatever your own store syncs. Pass `storage: null` to keep it in memory alone. Its keys there start with `earshot.log.`, which Earshot keeps for itself: an app that stored values of its own under such keys moves them before it updates. It goes in segments of about 64 KB, written at most every five seconds and only while no call to the glasses waits, so it never holds up a draw; only as the page goes away is it written at once, draw or not, after a save of the sharing state already on its way. It is read back at the next launch, and what is older than `maxDays` is deleted then; a launch after a crash logs `app.unclean`.
- **A report** is `await log.bundle()`, once the earlier launches have loaded: a line with the version and the preset, then every event, as JSON lines. Log what the report should say of your app as an event of your own first. Where it goes is yours.
- **A kind's name** is `group.name`, in letters, digits, `_` and `-`, at most 64 long, as the relay takes it.
- **Of your ids, Earshot logs only an action's**, and only one you listed in `actions` (`app.action`). Never a target's, a screen's (the glasses' events give how deep the screen is on the path instead), a box's, or a key you pass to `capped`. Caps are counted for each kind apart, so your keys never use up Earshot's.

What Earshot's own events hold, for your privacy text: when the app came to the front, went to the background or exited; an error nothing caught, by its kind and the place in the code it came from, never its message; each action the wearer ran, by its name when you listed it in `actions`, by touch or voice, whether it asked first, how it ended and how long it took; the phone's network and its type; stalls of the app; the kind of each touchpad input and a menu item's number; how long each draw took, whether the glasses took it and how many boxes of a page changed; for each hold its length, whether speech-to-text and the navigator answered, how long they took and their status code, and what kind of answer the navigator gave. Never what was on the glasses, what was said, or what a target is.

### Without a line of logging

- **A log is made for you.** `new Glasses(life, bridge)` with no `log` makes one on the bridge's storage (in memory if another log in use holds it), with the version `unknown` and the `production` preset, and ends it with the glasses. Make your own, as above, to name your version or preset, to add your own kinds, to name your actions or to share; to write nothing, pass your own made with `storage: null`, which keeps it in memory only.
- **Errors nothing caught** are logged as `app.error`: thrown or a promise refused, the error's kind when it is a standard one, and the script, line and column it came from (`main.js:812:14`), taken only from the event or a frame of the stack, never its message or its stack. In `production`, ten a minute at most.
- **Every action the wearer runs** is logged as `app.action`, once it ends: `via` touch or voice, its `risk`, whether it `asked` first, its `outcome` (`done`, `failed`, `blocked`, `gone`, `unknown`, `changed`, `left` when the wearer moved off its screen before it ran, or its screen ended its work, or `cancelled`, when another lifetime of yours ended its work) and `ms`; a failed one adds the error's kind. Nothing of its target.
- **Name your actions** as a web app names its routes: `createLog({ actions: ['open', 'delete'] })`. An action whose id is on the list is logged with its `id`; any other without one, so an id made from data, such as a private place's, never leaves the phone. Earshot's own (Go back, Go home, `earshot.share`, the moves on a screen) are named, known by how Earshot made them, so an action of yours that takes one of their ids is not; Go back, Go home and the moves are counted in `production` when they went fine.

### Share it with the developer

Off until the wearer turns it on. Give the log its transport when you make it, and the wearer a switch: `log.shareAction()`, an action you list with your others, or a setting on the phone, or both. A relay's `secret` may be a function, read at each send, for one the wearer types or changes after the log is made.

```ts
import { createLog, relayLogs } from 'earshot'

const log = createLog({ version: '1.0.0', storage: bridge, share: relayLogs({ host: 'https://relay.example.com', secret: () => secret }) })
await log.sharing(true) // when they turn it on: resolves at once
await log.sharing(false) // when they turn it off: stops at once, also a batch on its way, and forgets
log.shareStatus // { on, sentAt, problem: 'retrying' | 'refused' | null }, for the switch to show
log.onShareChange(() => showStatus(log.shareStatus))
const share = log.shareAction() // 'Share logs' while off, 'Stop sharing logs' while on; asks first
```

`shareAction(words?)` is `earshot.share`, risk `confirm`: tapping it, or saying it and tapping to confirm, turns sharing on or off. Without a transport it is blocked with "This app shares no logs". Its labels are Earshot's own, so they always read apart; change its blocked words: `{ none }`. If sharing changes while the glasses ask, the tap runs nothing and says the action is unavailable; the wearer picks it again.

The wearer's choice is kept. A launch after one that ended with sharing on turns it on by itself once the log has loaded, unless your app called `sharing` first. After the wearer turns sharing off, every launch starts clean until it is turned on again: turning on then shares the launch that turns it on, from its start (or, in the launch that turned it off, from that turning off), and never what other launches logged while it was off, nor what came before a turning off, as long as the storage took either its choice of off or its forgetting (when it took neither, a relaunch can read the old choice and share again; see the design). A choice the log cannot read, or that is neither on nor off, counts as off. If your app keeps the choice itself, call `sharing` before the log has loaded; a call after it still turns sharing off at once, but a batch may have gone by then.

Turned on, it makes a random install id, and every three minutes and when the phone is back online sends the new events to your relay, which stores them (see The relay). The relay is named with `https`, or plain `http` only on the same device. A batch the relay refused as one it never takes (400, or 413 for a single event) is passed; a 413 for more events makes the batches smaller; any other answer but a 2xx, or none, sends it again, so a secret set right later loses nothing. A transport may say what age of event it takes (`takes`); `relayLogs` takes what the relay does, four days back, so nothing older gets a batch refused, and a transport of your own that says nothing is sent every event. Each destination (`destination`; `relayLogs` names its relay) keeps its own record of what it was sent. A crash between a batch and the record of it sends that batch again at the next launch, and so may a launch that could not read that record; `earshot-logs` drops the copies.

Turned off, it forgets: it drops the install id, and nothing logged before is ever sent again under any id, whatever the clock did and whatever the log could read, as long as the storage took either its choice of off or its forgetting (above). Events logged after it in the same launch are sent if the wearer turns it on again in that launch; later launches start clean (below). `sharing(false)` resolves once that is saved; if it could not be, it rejects and nothing is sent until it is. Turned off when there is nothing to forget, it forgets nothing, so you can restore the wearer's "off" at every launch. The calls take effect one at a time, in order. A notice comes on a later tick, one for what changed at once. With no `share`, and in `test`, every call does nothing and `on` stays false; `log.end()` stops sharing and forgets nothing. Make one log at a time on a storage: one made after another's `end` touches the storage once that one has written its last. Events of the same launch share a session. Say in your privacy text that the log goes to your relay when the wearer turns this on, and that turning it off deletes nothing the relay already has: the relay keeps it for up to its `logDays` and one day more (31 by default).

## Alerts

An app on the glasses runs only while it is open in front. To reach the wearer when it is not, your server sends an alert to their phone, and the phone shows it as an ordinary notification, which the glasses show whatever is in front. The wearer pairs once: your app shows a code, and they type it into Earshot, a web app on their phone. When the service names where its phone app is, as Earshot's does, a wearer who has no Earshot yet is told on the same screen where to get it, and Earshot walks them through the rest, so your app needs no setup steps of its own.

```ts
import { action, alertsScreen, createStore, earshotCloud, evenPlace, webPlace } from 'earshot'

const alerts = earshotCloud({ host: 'https://alerts.example.com', app: 'app_yourapp' })
const store = createStore([evenPlace(bridge), webPlace()])

const pair = action({
  id: 'alerts',
  say: 'Alerts',
  risk: 'safe',
  run: () => {
    const opened = account.id
    router.open(
      alertsScreen({
        alerts,
        store,
        redraw: () => shell.redraw(),
        key: `alerts ${opened}`,
        changed: id =>
          fetch(`${myServer}/alerts`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
            body: JSON.stringify({ account: opened, installation, to: id, at: Date.now() }),
            redirect: 'error',
          }).then(answer => {
            if (!answer.ok) shell.notice('Alerts are paired, but this app could not save that. Open Alerts again.')
          }),
      }),
    )
  },
})
```

Your server then sends an alert to that pairing, with the server key the service gave your app. Here `curl` reads the key's header from its input, so the key is in no command line a process list could show, and `-q` keeps it from reading a configuration that could write the header out:

```sh
curl -q -X POST https://alerts.example.com/v1/alerts -H @- -H 'content-type: application/json' \
  -d '{"to": "pair_...", "text": "The build finished."}' <<HEADER
authorization: Bearer $SERVER_KEY
HEADER
```

- The screen asks the service for a code and shows it. It checks every three seconds whether a phone has typed it, and once one has it keeps the pairing in your store, under `earshot.alerts` and the service's name, and tells `changed` the pairing's id. Opened again, it shows the pairing it kept and checks that the phone has not removed it: once the service says it is still paired, `changed` hears its id again; if it is gone, `changed` hears `null` and the screen shows a new code. A pairing kept for one service (`Alerts.service`) is never shown or sent to another. Every alerts screen on the same store and key shows the same state, so make a new one at each opening or keep one, as you like.
- Leaving the screen stops the checks and drops the code at the service, in one step and only if no phone has typed it: a code a phone typed in the meantime is kept, and `changed` hears it. When the service cannot be reached the code is left to run out there. A pairing the screen lost track of that way is never hidden: the phone lists every app it is paired with, the wearer can remove it there, and pairing again replaces it. A code is good for ten minutes, and says it ran out at the time the service gave, even with no answer from the service; "New code" in Even's menu then gets another. "Send a test alert" sends fixed words to the paired phone, and "Unpair" asks first, then stops this app's alerts; `changed` hears `null` once the service has removed the pairing.
- If more than one account can use the app on these glasses, give each its own `key`, as above, and tie what `changed` sends to the account that opened the screen, read once when it opens, so one account's phone is never registered for the next. Your server should take the registration only from a request signed in as that same account, and only one your own app made: refuse a body that is not `application/json`, and, if the session is a cookie, ask for a token a page elsewhere cannot read (any CSRF protection). Otherwise a page elsewhere could register its own phone's pairing under the wearer's account and receive their alerts. Those checks are what make a registration the account's: a pairing id proves nothing by itself, since the alerts service knows it and has it in its addresses. Keep one destination for each installation of your app on a pair of glasses (`installation`, an id your app keeps), so a `null` from one installation clears only its own. The screen tells `changed` in order, but requests can still reach your server out of order, so keep the time each was made (`at`) and ignore a write older than the one you hold for that account and installation. A registration your server refused is the app's to say; opening the alerts screen again sends it again. Send it to your server over `https`, following no redirect. Close the alerts screen when the wearer signs out or changes account.
- `changed` is where your app hands the pairing's id to your server, which is the only part that sends alerts. When alerts screens are open over each other, the one on top that has a `changed` is told. The screen tells it one change at a time and waits for what it returns, a promise say, before the next, so your server hears them in the order they happened. It may be called again with the same id; send it again. What it throws or rejects with is yours: the pairing stays, and the next opening of the screen tells you its id again. `changed` is given the id alone. The pairing's secret stays in your store and goes only to the alerts service, in a header, when the screen asks after the pairing, tests it or removes it.
- The answer to an alert says `sent: 1`, or `sent: 0` when no phone is paired or the phone is gone. An alert is at most 1,000 bytes of text, thirty a minute for one user. The service shows it under your app's name.
- List the service's address in your app's `network` whitelist. Earshot holds no address of its own (E2).
- The pairing's secret is kept in your store's places. `webPlace()` keeps it in the web view's storage, which every page of your app's origin can read, so serve your app from an origin of its own.
- Once, on the phone: Earshot's notifications must be on, and the Even app must allow Earshot under its notifications. It lists Earshot only after Earshot's first notification, so Earshot's own test comes first. Earshot's phone app says all this itself. When the service gives its phone app's address with a code, the alerts screen says where to get it, under the code, with the address on a row of its own: `No Earshot yet? On your phone, open`, then `https://alerts.example.com`. The screen shows an address only if it fits one row and the lens draws it as the browser opens it: `https://`, a host with a dot and no port but `:443`, a path of letters, digits and `-._~/`, at most 32 characters after `https://`. A code that comes with no address, or one the screen does not show, is still shown, with the first two lines only; `earshotCloud` refuses a code whose address the screen would not show, so with it the screen says the service did not answer.
- A service you bring in place of Earshot's must let the wearer see and end every pairing, as Earshot's phone app does, and keep one pairing of your app for each phone: the screen unpairs nothing on its own, and when an answer is lost it leaves the pairing to the phone rather than guess. A pairing's id is where alerts go, so it must never be given to another pairing, even after the first one ended: a server still holding an old id must reach nobody.
- `Alerts` is an interface of five calls, the name of its service (a namespace: the screen hands a pairing kept under it to any transport of that name, so give a service of your own a name of its address and your app, as `earshotCloud` does), and the name of the phone app its codes are typed into (`phoneApp`, which the screen names). A code comes with the form to show it in, when the service has one (`display`), and with where to get the phone app (`phoneAppAt`, its `https` URL, `https://alerts.example.com/phone/`), and a service may say how often a code is checked (`checkMs`, three seconds otherwise). `earshotCloud` takes your app's public id only, `app_` and the rest, and refuses anything else, such as a server key given by mistake, so an app can bring its own service. `scriptedAlerts(['waiting', 'paired'])` stands in for one in tests and demos (E4), under a name of its own, so a demo never touches a real pairing.
- `words` changes the screen's words: what it shows, its actions' labels and hints, why one is blocked, and what the navigator is told of it. `waiting` may be a function of the phone app's name, `phoneApp => …`, so a translation still names the app that gave the code. `noPhoneApp`, the words before the address, may be one too. The screen puts the address on the row after them.

## Develop

To send a report or a change from outside, start with [CONTRIBUTING.md](CONTRIBUTING.md). A security hole is reported privately: see [SECURITY.md](SECURITY.md). What each version changed, and what an app must change for it, is in [CHANGELOG.md](CHANGELOG.md).

```sh
npm install
npm ci --prefix workerd   # Cloudflare's runtime, for the tests of the relay's Worker host
npm run check
npx vitest run --config vitest.sim.config.ts -t "<test name>"   # one test against the real simulator (Linux, with Xvfb)
```

The Worker's runtime is installed apart, in `workerd/`, because it runs on fewer machines than the rest: an app that installs Earshot from Git builds it with the tools in `package.json`, and must never need this one. `npm run check` says so when it is missing.

A change goes through a pull request. Run `npm run check` yourself before every commit. It also builds the package as an app gets it and compiles every example on this page against it, so an example that no longer compiles fails. The whole simulator suite (`npm run check:sim`, the job `sim`) runs on the pull request, not on your machine. The job `c3` runs the tests a pull request changed on the source as it was, and expects one to fail (C3). No test may call an outside service (E4): a guard refuses the usual ways on your machine, and on Linux CI runs the tests with no network but its own. CI also runs `check` on macOS, on Windows and on the newest Node, where the guard is all there is, and the simulator suite on Windows, where nothing catches a call from the simulator's page: Even's simulator there takes no proxy. The rules are in [CLAUDE.md](CLAUDE.md), and the steps in `.claude/skills`: `develop`, `review-loop` and `release`.

MIT licensed.

## Check before you submit

`earshot-check` reads your `app.json` and your build, and lists what Even Hub's review would turn down. Run it after every build.

```sh
npx earshot-check                                  # app.json and dist
npx earshot-check plugin/app.json plugin/dist      # other places
npx earshot-check --allow demo://local             # a URL that is the app's own and never leaves it
```

From [Even Hub's submission rules](https://hub.evenrealities.com/docs/ship/app-submission):

- `package_id` is reverse-domain, lowercase, with no hyphens or underscores.
- `edition` is the current one.
- `name` is at most 20 characters and does not contain "Even".
- `version` is `x.y.z`, and `min_sdk_version` and `entrypoint` are present; the entry point is a file in the build.
- Each permission has a name and a description of 1 to 300 characters, and `network` has a whitelist.

Earshot's own, stricter:

- `version` matches `package.json`, and `min_sdk_version` matches the installed SDK.
- Each whitelist entry is an origin, such as `https://api.example.com` or `wss://*.example.com`.
- No URL anywhere in the build is outside the whitelist. Scripts are read as JavaScript, so a URL joined from parts is found, and one whose host is only known at run time counts as outside. A script that cannot be read as JavaScript is reported.
- The build writes nothing to `localStorage` itself. Each `localStorage.setItem`, each assignment to a key of `localStorage` and each `Object.assign` onto it is reported by file, line and column, since an installed app's web storage can start empty at each launch; keep what must last in a store. A read is not reported, so a build may move what an older one kept there. Nor are a removal, `sessionStorage`, or a variable or a property of your own that is only named `localStorage`. A store's own `webPlace` is not reported: it is the mirror of a place that lasts. `indexedDB` is lost the same way, but the check does not look at it: what writes there cannot be told from a built script.

The same checks are functions in `earshot/check`: `checkApp`, `manifestProblems`, `scan`.

## Run your app in the simulator

Even's simulator can be driven from a test or a script. `earshot/sim` starts it on your page, sends touchpad input, reads the page's console and takes pictures.

```ts
import { Simulator } from 'earshot/sim'

const sim = await Simulator.start({ url: 'http://127.0.0.1:5173/' })
await sim.logged('ready') // the next console entry that says so
await sim.input('tap') // tap, double, up, down, press, release, menu
const png = await sim.screenshot('glasses') // or 'phone'
await sim.stop()
```

- Install `@evenrealities/evenhub-simulator` in your project; the driver finds it there.
- `sim.until(what, check, ms)` waits for anything else, and says what the console and the simulator last said when time runs out. The simulator can only be asked, not listened to, so waiting asks it ten times a second.
- The simulator listens on a port the driver picks, and another program can take that port first. A simulator that exits before it answers, or that never answers on a port another program then holds, is started once more on another port.
- Each run has its own home folder, removed by `stop`. Every process it starts has a hard time limit, an hour unless you pass `limitSeconds`.
- On Linux without a display it starts a hidden one, which needs `Xvfb`. A bare CI machine also needs the simulator's libraries: on Ubuntu, `xvfb libwebkit2gtk-4.1-0 libasound2t64`.
- Input reaches the app only when its page has a container that captures events.
- `Simulator.start({ url, mic: true })` gives the simulator a microphone that hears a steady tone, on Linux, and `await sim.hold(1200)` holds the touchpad that long. With `transcribe: scriptedSpeech(['open voice', 'go back'])` in your app, which hears one line a recording and calls no service, that tests a voice command end to end.
- `new Glasses(life, bridge, { trace: true })` writes what the glasses show to the console: all of it, words a voice heard and a pairing code included, so turn it on only in a build for tests. Then `await sim.shows('Threads')` waits for it, `sim.shown()` gives the lines, `sim.menu()` the items of Even's menu, and `await sim.pick('Refresh')` picks one.
- A log made with the preset `test` writes each event to the console. `sim.events()` gives those the driver has read, in order, and `await sim.event('glasses.draw')` waits for the next event of that kind, or `sim.event(e => e.l === 'warn')` for the next one a check takes.
- The driver is tried with the real simulator on Linux and on Windows, and on macOS with a stand-in for it.
- The simulator is not the glasses: check fonts, scrolling and timing on the device.

## Reading the logs

`earshot-logs` reads what your relay kept of the logs wearers shared, from the relay's log folder or from an R2 bucket, and prints one timeline: every batch merged, sorted by time, with copies dropped.

```sh
npx earshot-logs --dir relay-logs                       # a Node relay's log folder
npx earshot-logs --bucket my-app-logs --since 6h        # an R2 bucket, through its S3 API
npx earshot-logs --dir relay-logs --install 3f9a --level warn --kind glasses.
npx earshot-logs --dir relay-logs --jsonl > logs.jsonl  # the events as JSON lines, each with its install as i
```

```
2026-12-02 09:41:07.112  3f9a0c k3f9#412  warn   glasses.slow  {"input":"tap","ms":1840,"drawMs":1610}
```

- Each line is the time in UTC, the first six characters of the install, the session and the event's number in it, the level, the kind and the fields.
- `--since` takes minutes, hours or days (`30m`, `6h`, `2d`), a day unless you say. `--install` takes an id or its first characters, `--level` that level and worse (an event with no level, shown as `-`, only without `--level`), `--kind` the start of a kind: a group such as `voice.`, or one kind.
- A bucket is read with an R2 API token that can read it, from `EARSHOT_LOGS_ACCESS_KEY_ID`, `EARSHOT_LOGS_SECRET_ACCESS_KEY` and `EARSHOT_LOGS_ENDPOINT` (`https://<account id>.r2.cloudflarestorage.com`). The tool prints none of them.
- Anyone who finds the relay can post to it, so an event may be forged. A line that is not an event is skipped, and every control character is printed as its escape, so an event cannot print a second line or reach your terminal.
