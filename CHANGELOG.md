# Changelog

What each version of Earshot changed, newest first. A version is a tag on `main`: `v0.0.42` is version 0.0.42. A line
that starts with **An app must** says what an app written against the version before has to change.

Earshot's API will change until two apps run on it. Before 0.0.37 these notes were written after the fact, from what
each version's commits say: they name what a version added, and may miss a change an app had to make.

## 0.0.71 (2026-12-07)

- A hold to talk lives through a phone's notification on the lens, and through Even's menu. The glasses report each
  as `foreground` when it opens and `background` when it closes, and the shell took that `background` for leaving the
  app: it dropped what the wearer had said, also a command it was still deciding. Now a `background` is leaving the
  app only when nothing covers it, and an exit leaves for good. A hold that something covered records on to its release.
  The glasses can give a release made under a notification to the notification, so such a hold is sent only at a
  release that names the touchpad its press named, and dropped at any other touch or at its longest length; a press
  that drops it starts a new hold. A hold whose press named no touchpad ends as the cover goes, as before.
- A hold or a release whose parts name two different touchpads, or one Earshot cannot read, or one only its raw data names, is no input. While Even's menu or a notification
  covers the app, no tap, swipe or double tap acts on the screen under it.
- A microphone the phone stopped without a word, whose open is then refused, is reported as not open, and a hold is
  no longer failed by the refusal of an open that was asked for before it.

## 0.0.70 (2026-12-04)

- Every app keeps a log on the phone, and a wearer can share it with the app's developer. `createLog` keeps typed
  events in the Even app's storage for `maxDays` (3) and up to `maxEvents` (8,000), with no content: free text goes
  through `scrub`, `errorFields` or `failureFields`. Earshot logs its own work (launch, an unclean end, the network,
  input, draws, holds, speech, the navigator, errors nothing caught and each action the wearer runs); an app adds its
  own kinds with `kind`, and names the actions whose id may be logged with `actions`. `Glasses` makes a log for an app
  that passes none.
- Sharing is off until the wearer turns it on: `relayLogs` sends to the app's own relay, and `log.shareAction()` is a
  ready-made action that asks first. Turned off, nothing logged before is ever sent.
- The relay keeps what it is sent with `logs` and `logDays` (30, from 1 to 36,500), in a folder or an R2 bucket, and
  `pruneLogs` deletes old days. `npx earshot-logs` reads them back as one timeline.
- When the row or label a confirmation was about says something else by the tap, the tap now runs nothing and the
  shell says the action is unavailable, so the wearer picks it again, instead of asking again in place.
- **An app must** move any values it keeps in the Even app's storage under keys that start with `earshot.log.`
  before it updates: the log writes there. An app that wants no log in storage passes a log made with
  `storage: null` to `Glasses`. Code that calls `getLocalStorage` through `EvenStorage` must take `null`. A relay
  that builds the settings it gives `relayOptions` itself must add `logs` and `logDays`; `undefined` keeps no logs.

## 0.0.69 (2026-12-04)

- An app that builds with Vite and keeps a store with `webPlace()` now passes `earshot-check`. Vite's production
  build saw that `webPlace` was never given a storage of its own and wrote `localStorage.setItem` into the app, which
  the check reported as a write of the app's. `webPlace` now reaches the web view's storage through a function, which
  a build does not fold to the global.

## 0.0.68 (2026-12-02)

- The alerts screen tells a wearer who has no phone app yet where to get it, under the code, when the service gives
  its phone app's address with the code (`phoneAppAt`): "No Earshot yet? On your phone, open", and the address with
  its `https://` on a row of its own. Earshot's phone app walks the wearer through the rest, so an app needs no setup
  steps of its own for alerts. A code from an `Alerts` of the app's own may carry the address too, and `noPhoneApp` in
  `words` changes the words before it. The screen shows only an address that fits one row and that the lens draws as
  the browser opens it: `https://`, a host with a dot and no port but `:443`, a path of letters, digits and `-._~/`, at most
  32 characters after `https://`. `earshotCloud` refuses a code with any other address (E14).
- A page of a text now holds only the rows that fit in the 999 bytes a text box takes, whole, and the wearer swipes to
  the rest. Before, a page of many bytes, as in a script of three bytes a letter, was cut where the bytes ran out, and
  what followed on that page could not be reached. A swipe or a screenful moves by the rows a page holds, so
  no row is skipped.
- **An app must** add `noPhoneApp`, the words before the address or a function of the phone app's name, to a whole
  `AlertsWords` it declares. An app that translates the alerts screen must add it too, or those words show in English
  under its own. A word that comes as `undefined`, where an app's type settings let it, now keeps Earshot's own, as an absent
  one does.

## 0.0.67 (2026-12-01)

- An installed Even Hub app has been reported to start each launch with its web storage empty. A store's first
  place must now last across launches: the Even app's storage (`evenPlace`), a place of the app's own that says
  `lasts: 'launches'`, or `memoryPlace` in tests. A store of the web view's storage alone could lose everything it
  kept at every launch.
- A save or a removal that no place that lasts took now rejects with `StoreError`, and is not written to the web
  view's storage either. Before, it resolved when the web view's storage alone took it, and the next launch could
  bring the old value back.
- **An app must** pass `evenPlace(bridge)` first to `createStore`, before `webPlace()`, and give a place of its own
  `lasts: 'launches'` if that place lasts, declared with `satisfies Place` (typed `: Place`, it no longer says so).
  Pass the places where the store is made, `createStore([evenPlace(bridge), webPlace()])`; a list typed `Place[]` is
  not taken. An app that passed the web
  view's storage first and holds, under one key, two different texts saved before it used Earshot now reads the Even
  app's, where it read the web view's.
- `earshot-check` reports each write the build itself makes to `localStorage`, by file, line and column. Reading
  is not reported, so a build can move what an older one kept there. **An app must** keep what it wrote there in a
  store, or the check fails. `indexedDB` is lost the same way; the check does not look at it.

## 0.0.66 (2026-12-01)

- Alerts: an app's server can reach its wearer while another app is in front. The app opens `alertsScreen`, which
  shows a code to type into Earshot on the phone, checks until a phone has typed it, keeps the pairing in the app's
  store and tells the app the pairing's id (`changed`); the server sends alerts to that id, and the phone shows each
  as a notification, which the glasses show whatever is in front. The screen's menu has New code, Send a test alert
  and Unpair. See the README's Alerts section.
- `Alerts` is the transport, which an app can replace; `earshotCloud` is the hosted service's and `scriptedAlerts`
  stands in for it in tests and demos. Rule E2 names `src/cloud` as the third folder that may open a connection.
- The example app has an Alerts action when built with `EARSHOT_CLOUD` and `EARSHOT_CLOUD_APP`, or opened with
  `#alerts=waiting|paired`.

## 0.0.65 (2026-11-28)

- A swipe on a text counts from what the wearer has read. A swipe made before the glasses have drawn the last one
  goes on from where that one reached, and text that came in the meantime is laid out after them.
- What belongs to a screen ends with it: a hold and a question that waits for a tap are called off when the
  screen changes, and a menu pick from the screen before does not reach the next one. A voice turn that is being
  decided is called off too, unless its words were already handed to an agent of the app: that agent may finish and
  say what it did, as in 0.0.46, and nothing else of the turn runs.
  A screen opened again after it was left starts at its beginning.
- One press of a touchpad records once, and a closed router sends the glasses nothing more.
- Live speech from Flux numbers the turns it tells itself, one by one and on across lines. Before, an id was made
  from the speech service's own number, and one number gone wild hid every turn after it, for the rest of the
  session.
- A turn the service numbers more than 2^32 ahead of the newest of its line is not told: no line has that many.
- `Turn.id` still counts up and stays the same while a turn grows. Where the service's numbers skip, the ids no
  longer do.
- The router tells every listener of a change of screen, also when one of them throws.
- "Choose this one" and the row by name are one choice only when the model is told the same of both and both
  ask as much before they run: the row by name reads as the row on show does, and is of the list's very action
  or of another with the same hint and risk; never a rolling item of another action. They were one choice whenever the names matched, so a vote split between the
  two could run an action of the same name that asks nothing, where the row on show asks first.
- A vote that needed both, and "choose this one" by itself, run the row on show, as a tap on it would. When
  something else is on show by the time the model answers (another row, another label or hint, another risk),
  the shell asks before it runs the row that was meant, and says at once when that row is gone. The row is held to what the model was told as its action runs it, and nothing runs once a new hold has begun.
  A lone "choose this one" ran whatever row had come under the cursor. A candidate that "choose this one" gave its vote to is that row too, when it is tapped. So it is for a row the app keeps to itself, of which the model is still told nothing.
- Changed: "choose this one" asks first on a list whose action `action()` did not make (a copy of one, or an object built from the `Action` type). Such an action looks its own row up as it runs, so Earshot cannot hold that row to what the model was told. It ran at once. An app that makes its actions with `action()` sees no change.
- What Earshot reads of an app is an answer, not an act (E22): the fields of an action, a target and a screen, and what `blocked`, `targets`, `actions`, `context` and `view` return, may be read at any time and more than once. Its promises hold across what changes while it waits for the model or a tap, and are not made for an answer that throws or that changes the app as it is given.
- A `navigator()` you call from one of your agents hears what you hand it, as before. The shell takes back only what it wrote itself: its line about the row under the cursor goes when that row is private, gone or no longer under the cursor by then. Its "choose this one" is held to the row its model was asked about, as the shell's own is.
- "Tap to confirm" is not asked over "Listening": when a new hold began while the shell read what to ask, it asks nothing.
- A tap on "Tap to confirm" runs only what the question named: when the row or its action says something else by the tap, the shell asks again. It ran whatever the row had become.
- A notice shown during a hold is carried over when the next screen is on show, not as the old one is left: so not when the router is closed, or when the screen that was to take its place cannot be entered, and not over a notice the next screen gave as it was entered. It is shown for the time it has left then, and not over anything shown while the hold was being ended, or a card the next screen put on the glasses itself.
- A notice whose time is up no longer takes away a card the app has put on the glasses since.
- A relay that has a secret asks its three calls for it too, not only live speech. A call that does not say it is
  answered 401 before anything is forwarded; one the relay does not forward at all is answered 404 first, as before. A relay with no secret answers as before.
- `openRouter({ host, secret })` says the secret with each call. With a secret, the relay is named by its address
  alone with `https`, the calls go to the address that was checked and take no redirect, and an error carries no
  `cause`.
- **An app must** give `openRouter` its relay's secret when the relay has one (`SECRET`, `EARSHOT_RELAY_SECRET`),
  or a hold says "Voice is off for now". That goes for a relay with live speech, and for one that had a secret set
  with no live upstream, where the setting used to be ignored.
- **An app must** give such a relay a fitting secret or take the setting out: one under 16 characters, or over 1,024
  as JSON writes them, was ignored before with no live upstream and now makes no relay.

## 0.0.64 (2026-11-28)

- Every action says its `risk`: `safe`, `confirm` or `voice`. An action without one counted as `safe`, so it ran
  at once whenever the navigator's model was sure of it, though the model reads names and context that someone
  else may have written. An action made without a risk is now refused, by the types and when it is made.
- **An app must** give each `action({ ... })` a `risk`. `safe` keeps what an action without one did, `voice` asks
  for a tap to confirm when words chose it, and `confirm` asks from a touch as well.

## 0.0.63 (2026-11-26)

- An option said by its very words is chosen without asking the navigator's model, whatever case and punctuation
  the words came with. Speech-to-text writes "Go back!" and "Refresh." as sentences, and with the mark the model
  was at times no longer sure of the command, so the words went on to the app's agents or to "Which one?".
- **An app must** not count on its model being asked about words that are exactly one option's label: a wrapper of
  the model no longer sees those.

## 0.0.62 (2026-11-26)

- A notice shown while the touchpad is held goes under "Listening" and no longer over it. It wrote over it, until
  the next sound drew the meter again.

## 0.0.61 (2026-11-26)

- A hold ends when the screen changes under it: the microphone is let go of for it and "Listening" goes at
  once, though the touchpad is still down. It went on recording until the release, and then dropped what it had.
- So a notice the app showed when it changed the screen stays. The meter of the hold wrote over it at once, and
  the release took it away.

## 0.0.60 (2026-11-26)

- A list the shell made itself (the candidates, an action's targets, "More…") closes when a row of it is said by
  name, as it does at a tap. The row ran and the list stayed open over the screen.
- On the shell's list of an action's targets, "choose this one" and the row by name are one choice, as on a list
  of the app's screen.

## 0.0.59 (2026-11-26)

- A relay that is not set up makes the glasses say "Voice is off for now". They said "The service is busy",
  as for an upstream that is busy, since `notSetUp` answered with the same status.
- **An app must** expect 501, not 503, from `notSetUp`, if it looks at the status itself.

## 0.0.58 (2026-11-26)

- A notice the app showed after it changed the screen stays when the command that was being decided is dropped.
  The dropped command took away whatever was on show, so the user saw no reason why the words led to nothing.

## 0.0.57 (2026-11-26)

- An option that counts toward another names it: `same`, the other's id. "Choose this one" names the row it
  stands for, so an app that wraps the model can add the two up as the navigator does.

## 0.0.56 (2026-11-26)

- No further agent is asked once the screen changed while a command was being decided. When the navigator passed
  the words on after the screen had changed, the next agent was still handed them, with the new screen's actions.

## 0.0.55 (2026-11-26)

- An option of the navigator's question names what it would run: `action` and `target`. `SURE_AT` is the chance
  from which the navigator is sure. An app that wraps the model needs neither the options' words nor the number.

## 0.0.54 (2026-11-26)

- On a list, "choose this one" and the row under the cursor by its name are one choice for the navigator. When
  its model split a vote between the two, neither was sure, and the user was asked "Which one?" with two rows
  that did the same thing.

## 0.0.53 (2026-11-26)

- A rolling item with no text of its own is offered to the navigator's model with its action's `hint`. From
  another screen it was offered by its name alone, with no word of what it does.

## 0.0.52 (2026-11-26)

- `notSetUp`, from `earshot/relay`, is the answer of a host that cannot refuse to start when its settings make no
  relay: 503 that any page can read, and the browser's first check answered. The example's Worker uses it; a
  Worker without it answers with the runtime's own error, which a web view takes for a lost connection.

## 0.0.51 (2026-11-26)

- The relay forwards only the calls the developer names, of `speech`, `decide` and `compact`: `calls` in its
  options, `EARSHOT_RELAY_CALLS` for the Node server and `CALLS` for the Worker. Unset, it forwards all three.
- **An app must** pass `calls` to `relayOptions`, if it calls that itself, as a Worker does: `calls: env.CALLS`,
  or `calls: undefined`.

## 0.0.50 (2026-11-26)

- The relay answers an upstream's error with its status and none of its words. It passed the error's text back,
  and an upstream may quote in it what the user said.
- **An app must** tell an upstream's errors apart by status, if it read their text from the relay's answer.
  Earshot's own transports always did.

## 0.0.49 (2026-11-25)

- `glasses.micLeftOn` says that the glasses' microphone may still be on though nothing listens, because a close
  failed, and `glasses.onMicLeftOn` is told each time that changes. An app can now warn of it after a hold too.
- The stand-in for tests fails a close of the microphone on request: `fake.refuse('mic close')`.

## 0.0.48 (2026-11-25)

- `LIST_ROW_WIDTH` is how wide a row of a list is, so an app can fit a row before the list cuts it: keep the end
  of a row whole, or break it between words.

## 0.0.47 (2026-11-25)

- The simulator driver starts the simulator once more, on another port, when another program took the port the
  driver had picked for it. Such a start failed, or with Even's simulator ran out of time.
- A start no longer waits without end on a port whose holder takes the call and never answers.

## 0.0.46 (2026-11-25)

- What an agent says after it handled the words is shown also when the agent itself went to another screen. It was
  dropped with every other verdict of a turn whose screen had changed.

## 0.0.45 (2026-11-25)

- A tap on a list runs only the row the glasses show the cursor on, and a gesture a screen of boxes ties to an
  action runs only what the screen on show ties it to. A touch that comes while a redraw is still being written to
  the glasses is dropped; it ran what the newest frame held, which was not yet on show.
- A picture the glasses refuse is sent again, as a refused text already was.

## 0.0.44 (2026-11-24)

- A tap or a swipe that takes a notice away does nothing else. It also ran the row under the cursor, which the
  notice covered. A double tap still goes up, and a pick from Even's menu still runs.
- A tap or a swipe reaches the page only once the glasses have taken a notice away in full, and answers a question
  only once the glasses show that question.

## 0.0.43 (2026-11-24)

- A gesture Even's SDK does not know is no input. It was read as a tap, and a tap runs what the cursor is on.
- An event whose parts name different gestures is no input either, nor is a pick from the menu whose item the SDK
  could not read. A gesture that arrives with sound is no longer dropped.

## 0.0.42 (2026-11-24)

- The simulator driver, `earshot/sim`, runs on Windows.

## 0.0.41 (2026-11-24)

- The relay's three calls for a hold work on a Cloudflare Worker again. In 0.0.36 to 0.0.40 each of them was answered
  502 there; the Node server was not affected.
- **An app must** deploy its relay again from this version, if it runs the relay as a Worker.

## 0.0.40 (2026-11-24)

- Earshot is tested on macOS, on Windows and on the newest Node as well as on Linux.

## 0.0.39 (2026-11-24)

- The example app stands alone: copy `example/` out, install and run it. The README's "Your first app" says how.

## 0.0.38 (2026-11-24)

- **An app must** build with Node 24 or newer. Earshot asks for the Node it is built and tested on.

## 0.0.37 (2026-11-23)

- A request takes what `toWav` gives as its body: its type says the bytes are in an `ArrayBuffer`.
- The package is tested as an app installs it, and every example of the README is compiled against it.

## 0.0.36 (2026-11-23)

- Live speech: words while they are said, turn by turn, with `fluxLive` and its offline stand-in `scriptedLive`.
  The relay takes it over one WebSocket, on the Node server and on the Worker.
- A text view with `end: true` shows its last lines and goes on showing the last as the text grows.
- **An app must** build with Node 22 or newer.

## 0.0.35 (2026-11-23)

- The navigator's choice can be turned down: a swipe hands the words to the app's agents.

## 0.0.34 (2026-11-23)

- The microphone is open while anything listens, so an app can hear for longer than a hold: `glasses.listen`.
- **An app must** use `listen` where it used `openMic`, `closeMic` or `onAudio`. They are gone.

## 0.0.33 (2026-11-22)

- The relay's two hosts are one server: the Worker takes the models the Node server takes.

## 0.0.32 (2026-11-22)

- The relay gives speech 28 seconds, not 10, so a long recording is not cut off.

## 0.0.31 (2026-11-21)

- A voice request ends with its command, and an error carries the status of its own request.
- `scriptedSpeech` stands in for speech-to-text in tests.
- A command waits 45 seconds for the words and then its answer.

## 0.0.30 (2026-11-21)

- A recording over a minute is transcribed in parts, cut at its quietest moment.

## 0.0.29 (2026-11-21)

- The voice overlay is a rounded card along the bottom, and the page stops above it.

## 0.0.28 (2026-11-21)

- Beside its targets, an action alone is offered to the navigator as the list of them.

## 0.0.27 (2026-11-21)

- An action can show its targets on the app's own screen, and a target can carry its own risk.

## 0.0.26 (2026-11-21)

- Double tap goes up. The stack is the path from home to the screen on show, never a history, and `Router.jump`
  replaces the path.

## 0.0.25 (2026-11-21)

- An action is offered to the navigator's model with each of its targets.

## 0.0.24 (2026-11-21)

- The navigator hands its model the turn's lifetime.

## 0.0.23 (2026-11-21)

- A list the shell made passes on that the words chose its row.

## 0.0.22 (2026-11-21)

- No agent is asked once a command was called off.

## 0.0.21 (2026-11-21)

- `risk: 'voice'` asks before an action runs when the words chose it, and runs at once from a touch.

## 0.0.20 (2026-11-21)

- A hold tells the app when it starts to listen (`onListen`), and drops what was said if the screen changed.

## 0.0.19 (2026-11-21)

- Leaving the app calls a command off.

## 0.0.18 (2026-11-21)

- Bars rise with the voice while a hold listens. Any touch calls off a command that is being decided.
- An agent gets the recording, and `maxHoldMs` sets how long a hold may record.

## 0.0.17 (2026-11-20)

- Every input a screen takes is an action, so voice can do whatever touch can. A boxes view binds a tap and each
  swipe to an action, and takes no raw input.

## 0.0.16 (2026-11-20)

- No rebuild of the page starts while the microphone opens.

## 0.0.15 (2026-11-20)

- An app that watches the draws is told when a frame has to wait.

## 0.0.14 (2026-11-20)

- Pictures in a frame, and a way for an app to watch the draws.
- The overlay writes in the input box, so an app has seven text boxes.

## 0.0.13 (2026-11-20)

- Voice is paid by the developer, through a relay that holds the developer's key. Sign-in with a user's own
  OpenRouter account is gone.

## 0.0.12 (2026-11-20)

- The navigator's model (Jev), speech-to-text and compaction, through OpenRouter.

## 0.0.11 (2026-11-20)

- The navigator's question, the rolling set and context.

## 0.0.10 (2026-11-20)

- Hold to talk, and the stack of agents with an offline navigator.
- The example app has a manifest, a build and a pack script.

## 0.0.9 (2026-11-20)

- Screens on the glasses, run from the touchpad.

## 0.0.8 (2026-11-20)

- Boxes drawn on the glasses, and input read from them.

## 0.0.7 (2026-11-20)

- The simulator driver: run an app in Even's simulator from a test.

## 0.0.6 (2026-11-20)

- Storage: one store over two places, where the newest copy wins.

## 0.0.5 (2026-11-20)

- Text for the glasses: measure, fit and split with Even's own widths.

## 0.0.4 (2026-11-20)

- The store check reads scripts with acorn, not with the TypeScript compiler.

## 0.0.3 (2026-11-20)

- The store check: the manifest's rules, and a scan of the build for addresses.

## 0.0.2 (2026-11-20)

- Lifetimes: what a screen starts ends with it.

## 0.0.1 (2026-11-20)

- Actions as data, and the router.
