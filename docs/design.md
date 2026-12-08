# Design

## The idea

On glasses, most of what a user wants is "go there" or "do that". Earshot's opinion: say it. Hold the touchpad, speak,
release. The app declares what is possible right now as data, so one small, fast model can pick from it, and a stronger
agent can use the same list as its tools.

The centre is the action list, not the router. The menu, touch, voice and agents are four callers of the same actions.

## Layers

```
your app          screens, actions, its own agents, its transports
earshot           actions · router · renderer and touch · hold and the agent stack · navigator
Even Hub SDK      the bridge to the glasses
```

One package. The navigator's model (Jev) is built in and on by default, behind one interface (E4).

## Actions (slice 1, built)

`action({ id, say, risk, blocked?, targets?, choose?, run })`.

- `say` is the label on the glasses and what the navigator reads.
- `blocked()` returns why the action does not apply now, or null. A menu stays fixed; the action answers when picked.
- `targets()` lists what the action could be aimed at: `{ id, say, value, private?, risk? }`. A target's own `risk`
  replaces the action's. `choose()` shows the targets on the app's own screen when touch picks the action; without
  it Earshot lists them.
- `risk` is `safe`, `confirm` or `voice`, and has no default: an action made without one is refused (E21), so no
  action runs on the navigator's word because its app said nothing. `confirm` asks before running, `voice` asks
  when words chose it, and only a tap answers.
- `run(targetId)` returns an outcome: `done`, or not done because `blocked` (with its words), `target` (one is needed),
  `gone` (the chosen target left, E5) or `unknown`.

## Router (slice 1, built)

A stack of screens over a home screen. `open`, `replace`, `back` (false at home), `goHome`, `close`.

- A screen is `{ id, actions?, enter? }`. `enter` receives a lifetime that ends when the screen leaves the stack
  (E7). A screen covered by another keeps running.
- A lifetime owns cleanups, timers and listeners, carries an abort signal, and guards an `await` so the code after
  it does not run for a screen that is gone. It has no sleep: a delay is a timer, and waiting for something is its
  event.
- `router.actions()` is the current screen's actions, then the app's. A screen's action replaces the app's action of
  the same id.

## Text for the glasses (slice 1, built)

`textWidth`, `fitText`, `wrapText`, `cleanText`, `oneLine`, `hasGlyph`, in `src/glasses/text.ts`. The widths are Even's
own, from `@evenrealities/pretext`, which is taken from the firmware's font; Earshot keeps no width table. `wrapText`
returns the lines, which Even's package does not, because the renderer draws lists and pages as lines of text. Its
lines are ones the glasses do not break again.

Scrolling, dates and the limits on a container's length are not here: one app scrolls, one formats dates, and the
limits belong to the renderer.

## Storage (slice 1, built)

`createStore(places)` gives `get`, `set` and `remove` by key, with text values. An app passes two places, the Even
app's storage and the web view's: each has lost data between launches. Every save is stamped, so a read takes the
newer copy and repairs the other, and a remove is a stamped save of nothing, because the SDK has no delete. Changes to
one key run in order. `src/store.ts` names the SDK's two storage calls by shape, so it does not import the SDK (E1).

- **The web view's storage can lose everything at every launch.** Developers report that an installed Even Hub app
  starts each launch at a new address, so its `localStorage` and `indexedDB` are empty (reported, not yet tried on
  the glasses here). So what must last is kept in the Even app's storage, and the web view's copy is a mirror.
- **A store's first place lasts across launches.** A place says so with `lasts`: `'launches'` for the Even app's
  (`evenPlace`) or one of the app's own, `'tests'` for `memoryPlace`; `webPlace` says nothing. A store whose first
  place does not last is refused, by the types and when it is made, and the store keeps its own copy of the list.
  First, because between two copies with no stamp (text saved before the app used Earshot) the first place's wins.
- **A change counts only when a place of the store's own kind took it.** In a store with a place that lasts across
  launches, that is such a place: a test's place beside the Even app's vouches for nothing. The other places are
  mirrors, written as soon as one such place has taken the change and not before, so the store itself puts a change
  that failed in no place a later read could take it from, and a slow place holds no mirror up. The change is done
  when every write has settled. A change no such place said it took is an error; a read no place answered is one too.
  The error means the change was not confirmed, not that it is absent: a place that kept it and then failed to say
  so still holds it, and a later read finds it there.
- **The store takes a place at its word.** A place of the app's own resolves a write only once what it writes to has
  kept the text, and rejects a read it cannot answer; one that resolves on a server's error has told the store the
  text is safe. Every place gets every value, on a save and on the repair a read makes, so a store with a place off
  the device is no place for a secret.
- **A read gives the newest copy among the places that answer**, and repairs the ones that fell behind. So while
  the place that took a change cannot be read, a read gives another place's older copy, a removed value among them;
  it is right again once that place answers. It takes two failures to undo a change for good: a mirror that did not
  take a removal, and then the lasting place losing its own copy of it. The old value is then the newest one left,
  and a read puts it back. Nothing short of a record that outlives the storage it is kept in would tell the two
  apart, and the Even app gives none. The same holds for a copy stamped later than the change: a stamp is the
  device's clock, pushed past the newest stamp among the places that answered, so a change made while a place could
  not be read can get a stamp older than that place's copy, which then wins when the place answers again.
- **A place that throws is one that failed.** A read or a write of a place of the app's own that throws outright
  counts as one that rejected, so it cannot fail a change the lasting place took.
- **The store check holds an app's own code to it** (below): Earshot's rules and skills do not reach an app's
  repository, so what an app's developer or agent must know is in the types and in `earshot-check`.

## Simulator driver (slice 1, built)

`earshot/sim`, in `sim/`, outside `src` because it needs Node. It starts Even's simulator on a page, with its own home
folder, a hidden display on Linux and a hard time limit on every process, then sends touchpad input, reads the
console, takes pictures and waits for a condition. The simulator listens on a port the driver picks; when another
program takes that port first, the driver starts the simulator once more on another. The simulator gives a picture and a console, not the text on the
glasses. Reading what the glasses show, and a stand-in bridge for tests without the simulator, come with the renderer
in slice 2, which decides what a drawn frame is.

## Store check (slice 1, built)

`earshot-check`, and `earshot/check` from code. It reads `app.json` and the build and lists what Even Hub's review
would turn down: the manifest rules, and any URL in the build outside the network whitelist. It lives in `check/`,
outside `src`, because it needs Node; nothing in `src` imports it. What belongs on an app's whitelist stays the app's
own test.

One check is Earshot's own and no rule of Even Hub's: each write the build itself makes to `localStorage`, which an
installed app can lose at each launch (Storage, above).

- It reports every `localStorage.setItem`, every assignment to a key of `localStorage` (also one made by taking a
  value apart, and `++`) and every `Object.assign` onto it, however much else the build keeps in the Even app's
  storage: one value kept well says nothing of another.
- A read, a removal and a look whether storage is there are no writes, so a build may move what an older one kept.
  `sessionStorage` promises one session and no more.
- It does not look at `indexedDB`, though that is lost the same way. What writes there is a method on some object
  the script was handed, `put`, `createObjectStore`, a transaction's mode, and a built script does not say whether
  that object is the browser's. Reporting by name was built and taken out (review of this change, rounds 3 and 4):
  it failed builds that only read or cleaned up an old database, and builds with a store of their own named the
  same, and still missed writes. The README says to keep nothing that must last there.
- It says where each write is, file, line and column, and nothing of the key: that is the app's, and the check's
  words land in logs.
- `localStorage` is the browser's when it is the global, bare or on `window`, `globalThis` or `self`, and no name of
  the build's own hides it where the write is: a parameter, a variable or a property of the app's that is only named
  so is not reported, and hides the global only where the language says the name reaches: its own function or block,
  and not a parameter's default or a `switch`'s own expression for a name declared inside.
- A write through a value or a function that gives the storage is not followed. `webPlace` makes its own through a
  function, as the mirror of a store, which is why a store's build passes. A bundler that sees `webPlace` is never
  given a storage folds the storage to the global, as Vite's does, but leaves the function's call.
- A script file is parsed once for both scans. A script written into a page (`.html`) is read as a script, by its
  `type`, and so is what an `on…` attribute runs, for this check only: the URL scan reads a page as text, as it did.
  What a page shows as text, in a comment, in a `textarea` or in any other quoted attribute, is no script, nor is
  any other file: what a help text or a source map quotes is not run.
- The URL scan still names each URL it reports, as it did before this change: that is what `--allow` takes. A URL
  can hold more than a key does; whether to name its place only is open.
- There is no way yet for an app to say that a write is one it can lose. A way by key was built and taken out
  (review of this change, round 2): no app uses one (E8), and it put keys into logs. It comes with the first app
  that needs it.

## Renderer and touch (slice 2, built)

The only code that imports the SDK (E1). It owns the device limits as tested constants, redraws a page only when its
containers change, and maps the touchpad to actions: swipe moves, tap runs, double tap goes up (E10).

`Glasses` draws frames of boxes and reports input. A tap arrives with no event type, and so does a gesture the SDK
did not know, whose type the SDK leaves out; the host's own words for the event tell them apart. An event that names
a type the SDK did not read, or whose parts name different gestures, is no input: a tap runs what the cursor is on,
and nothing is taken for one. The host's words are read all the way down, each part once; an event of more than a
thousand parts is no input, since what was not read may name a type. A pick from the menu is held to the same: no
input when the event also names a type the SDK did not read, carries a gesture, or names an item the SDK could not
read, which would otherwise be taken for item 0.

- One draw at a time, and only the newest frame waits. A page the glasses are known to show is rebuilt only when its
  boxes, its pictures' boxes or its menu change, at most once in 300 ms: text and brightness change in place, and the
  overlay rebuilds nothing. A page that is not known is built: the first one, one that an earlier load of the app
  left, and the next after a rebuild the glasses refused. A refused draw is retried after 0.5, 1, 2 and then
  4 seconds.
- A full-screen box behind the others takes the input. It holds no text of the page's, because the firmware animates
  a bounce on the box that takes the swipes. The overlay goes there, on the last lines, so the overlay
  costs no box: an app has seven of the eight text boxes. Earshot sets the front-to-back order of all of them.
- `overlay(text)` lowers the brightness of the page in place and draws the text, bright, in a card in that box.
- Input is one type: tap, double, up, down, hold, release, menu, foreground, background, exit. A hold or a release
  whose parts name two different touchpads, or a touchpad Earshot cannot read, is no input (E14), and so is one whose
  touchpad only the raw data names; one that names none is of an `unknown` touchpad.
- The Even app gives the page each event of the glasses as a task of its own, never inside a call the page makes to
  it. So no input of the glasses comes while the shell handles another, and the covered hold below is not built for
  one that does: a fake bridge can send an event from inside a call, but the glasses cannot.

`Shell` draws the router's current screen and runs actions from touch.

- A screen's `view` is a `list`, a `text` or its own `boxes`. A list shows the targets of one action. Lists are drawn
  as text, not as the SDK's list container: text can be dimmed in place, a list cannot. The row under the cursor is in
  a box of its own, so moving the cursor changes text and rebuilds nothing. A row is `LIST_ROW_WIDTH` wide, which an
  app reads to fit a row itself: the list cuts a wider one at its end.
- Even's menu lists the other actions. Each action keeps one item number on every screen, so a pick that arrives from
  an old menu cannot run a different action. Over ten, the rest fold into a list.
- A blocked action says why in the overlay for three seconds. A `confirm` action asks there first, and only a tap
  confirms. When what the question was about (the action's label or the row's) says something else by the tap, the
  tap runs nothing and the shell says the action is unavailable: the wearer picks it again and reads a fresh
  question. It does not ask again in place, since a second question can look the same on the glasses as the first
  (cut at the card's last line, or written in letters that look alike) while it does something else. A command the
  wearer spoke, whose row came to ask first after the model chose it, is still asked about: that is its first
  question. An action that needs a target and has none opens a list of its targets.
- A swipe on a text counts from what the wearer has read, since the glasses draw later than the app asks. `Frames` keeps of the frames asked for only those that can still matter: the last one the glasses took whole (for what a touch would run, E15), the one whose menu the glasses show (of these two only which screen it was and what a touch would run, once newer words are shown), the one whose words they show, the one being sent, and the newest. Of a text it keeps a copy of the title, the words and `end`, nothing else an app hung on the view. For each screen on the path it also keeps where the newest swipe not yet drawn reached on the text the wearer was reading, noted before the draw is asked for, until a frame as new is on the glasses or the screen leaves the path. So a stalled display holds three texts and one per swiped screen on the path, and all of it goes when the shell ends. A swipe goes on from where the last one reached; with none, it counts from the words the glasses show. So swipes land where they would had each been drawn before the next, and text that came in the meantime is laid out after them: each text in turn, a shorter one too, not only the newest. Of the texts drawn since a frame, `Frames` keeps three numbers (the line from which a reader who had left the end is taken back to it, how far down the shortest text that did not follow its end let a reader be, and whether any text followed its end), and those give the place that laying each text out in turn gives; a test holds them against the layout itself over random texts. A text counts at the moment its draw is asked for, before whoever watches hears of it, so texts asked for from inside the telling of another are counted in the order they were asked. A test holds that over random orders of swipes, new text, other screens and draws.
- `Glasses` tells `Frames` how far it is through `progressOf(glasses)`, which the package does not export: no app has a use for it. It is kept beside the glasses, not on them, so nothing is added to what an app sees of a `Glasses`. It says which frame is whole on the glasses, which frame the menu is from (a page can be built while a picture of it is still refused), which is being sent, and for each box of the page which frame its words are from: a box is written in place while a rebuild is held back, and one box can be taken while another of the same frame is refused. It notes each of these before it tells whoever watches, and tells `Frames` at each change until its lifetime ends, so nothing is kept past its use and a redraw or a swipe from an observer finds the frames as they are. Each draw has its own number, also one asked for from inside the telling of another. The router tells the shell of its showings the same way (`showingsOf(router)`): a screen on the path twice is two showings, and the shell is told each time showings leave, also when the router is closed. It tells the shell of every change of screen before it tells the app's own listeners, and one listener that throws keeps no other from hearing, so a hold, and a turn whose words no agent of the app has yet, is called off at the change itself whatever an app's listener does next. The shell draws the new screen in its own place among the app's listeners, as it always did, so a listener an app set before the shell has made its data ready by then. A swipe, the words of a frame and a pick from the menu belong to one showing, so a screen that was closed, or shown anew, keeps neither a swipe nor its words, and no pick reaches it from the menu of the showing before. The place a screen is read at (the cursor of a list, the lines of a text) is kept by showing too, so the same screen opened over itself, or opened again later, starts at its own beginning. A swipe not yet drawn is let go only by a frame of its own showing, and a draw whose showing changed while the app was asked for its view is dropped: the change draws itself. The same holds when the app moves on while it is asked for the rows of a list, and a frame asked for as the router was closed is taken back before it is sent. A hold's recording and the turn made of it belong to the showing the hold began on. A showing has left the path when the router let it go, not when its lifetime ended: an app may end the lifetime a screen was given, and the screen is drawn and swiped on as before. A touch does nothing on a showing that has left the path, and a swipe on a text is not taken while the glasses still show a view of another kind; a list or controls take a touch by E15 (below). The menu counts as the newer frame's as soon as that frame's words are taken, when the page needed no rebuild. A swipe on a text is taken only when the glasses show words of that very showing, so not before its first frame. A frame counts as on the glasses only when the glasses name that very frame, never because a newer number is shown: an app may draw frames of its own on the same glasses in between. A tap on a list, and a gesture a screen of boxes ties to an action, follows E15 (below): it counts only while the glasses show the very frame of this showing, whole, and not a page the app drew on them itself. A touch is held to the draw it began with: when anything the app is asked on the way (what kind of view it is, what the gesture is tied to, the list's action) has the app ask for another frame, the touch is dropped, and nothing more of the older view is read (a touch the frames already rule out reads nothing of the view at all: the shell goes by the kind of view it noted when it drew): the shell looks after each thing it asks the app, before it reads the next, and what a gesture is tied to is taken as one thing, once, so its action and its target are of the same binding. A touch that comes while the shell is in the middle of a draw, from the moment it asks the app for the view until `Frames` has the new frame's record (from the app's own view, or from whoever watches the draws), is dropped as well, and so is one that comes as whoever watches is told that a call to the glasses is about to be made: the glasses count as showing no whole frame while that telling runs, and as before it when it took the frame back. Nothing of the app is read for a touch that is dropped for that. Then, for a list: its action is read once at each draw, for its rows, its menu and the frame's record, which is the kind of view (read for the last time before the frame is asked for, so nothing the app does at a later read finds the shell between two frames), that action's name and the row under the cursor (a frame of boxes records the kind too, so a list and boxes that name the same action and target are not taken for one another), the row's id read once, before the draw is known to be the newest, for the record and for what the shell keeps of the draw; a tap needs the frame on show to record a row, and the same as the frame asked for last, as on `main` (a list shown with no row takes no tap, also when the app has since put a row into the very rows it gave), so a tap that comes while a redraw to another action or another row is on its way is dropped before anything of the list is read; then the list's action is read once more, before the row's id and only when the row exists, the row under the cursor must still be the one that frame was drawn with (the cursor may have moved since), and the action the list has now is run on it, so an action the app put in the list's place without a redraw, of the same name or another, is the one that is asked whether it is blocked and run, as on `main`; a spoken choice reads the action the same way and runs it without the check of the frames, as it always did. What "choose this one" stands for, which `main` tells the navigator since v0.0.54 so that it and the row by name are one choice, is read as `main` reads it: the list's action, then that action's name, then the row's id, and only when the row exists; since v0.0.60 also on a list the shell made itself, where saying a row closes the list as a tap on it does. Of a row the app keeps to itself the model is told nothing: the two are never one choice then, also when a rolling item of the same names is offered, so nothing says which row is under the cursor. The navigator is still handed what the row is, for the shell alone, so that "choose this one" said of such a row is that row and no other that has come under the cursor since; it runs at once only while the row is kept as it was when it was drawn. What the action of the list says, hints and asks is read before the model is asked, for every row: also one the app keeps to itself, and one that is not offered by its name, though the model is told none of it then. The shell holds the row to what was read before the model was asked, so an action that changes while the model is at work, or one put in its place, has the row asked first. `main` reads only the action's name there, so these reads must cost an app nothing: one that fails is kept as not given and fails no command ("Go back!" goes back on a list whose action cannot give its hint just then). And they are not made at all for words that are the very name of something else: where what was said fits options none of which is "choose this one", it is taken at its word first, and nothing of the row under the cursor or of its action is read (a hint that does something in the app when it is read does it for no "Go back."). Only where the words may mean the row, or the model has to be asked, are the three read, and what the row itself says with them, and then before either; and not once the command is over, as when reading which row it is made the app leave the screen, or reading one of these did: the rest is then left unread. Whether the app keeps the row to itself is read with them, once more than `main` reads it for what it tells the model of the screen, and so only here; a row that cannot say is taken to be kept. It is read last of them: where the row is kept by then, though it was not when the shell wrote for the model which row is under the cursor, that line is taken out again before any model is asked, and with it the option that names the row by the list's own action (E6). The navigator does this, on what the shell hands it with the row, so a navigator an app puts among its agents does it as well. What the shell writes of the row under the cursor it writes after the app has said its part about the screen, of the list as it is drawn then: a list the app drew again as it was asked, with another row there or none, is the one written of (`main` wrote of the row from before). The shell keeps which row that was, and the navigator's last look is told when the row it then reads is another: an agent, or the app as it was asked for its actions, may have taken the row off the list in between, and the line goes then as well. A rolling item of those names stays, as on `main`: the app put it there to be told. The row is looked at once more after the last thing the navigator reads of the app (what the action that offers it by its name asks), since that read may be what makes it kept; if it is kept then, the two are not joined after all. What goes out is the one line the shell wrote of the row. The shell hands the navigator the whole of what it wrote of the screen with it: where that still stands in the text as it was, however often, it is the line the shell added at its end that goes, and a line like it that the app itself wrote stays; where it no longer stands there (an agent wrote the screen anew for its own navigator), every line that reads as the shell's does goes, since the navigator cannot tell them apart and E6 comes first, and whatever else the agent wrote stays. What the app wrote is put back as text and nothing else, whatever signs it holds, and what was put back is not looked through again: a line like the shell's that stands right after what the shell wrote stays. The line goes as well when the row is kept by now, or gone: before a navigator tells its model, the shell asks the action of the list as it is drawn now for its rows and looks for the row by its id (E5), so it matters what the row is then: not what it was when the list was drawn, and not what an action the app has since put another in the place of still says. The same answer decides whether "choose this one" is counted with the row by name: a row that is kept or gone by then is one choice of its own, and a vote split between the two has the wearer asked which one. It is not written into what the row was when it was drawn: a row that came to be kept is still held to that when it runs, and so is asked first. And for a navigator the app put among its agents, the agent's word stands (Jarek, 2026-11-28): its model hears what the agent handed it, the text of the screen, the actions and the rolling items, as on v0.0.64, also when the app has changed since the agent was given the words. The shell takes back one thing only, the one thing it wrote itself: its line about the row under the cursor goes out of the text when the shell would not write that same line now (`WROTE`, on what the agent hears, beside `LEFT` and `NOTE`). That is so when the row is kept by now, or gone, or another is under the cursor, which the shell sees from the action of the list as it is drawn now, asked for the row by its id as above; nothing is put in its place. It goes for that reason alone: what a "choose this one" the agent hands on stands for by then says nothing of the line, which stays while the row it names is still under the cursor, also when the app took a row before it off the list (look 72). Everything else is the agent's: every action stays as the agent handed it on, the shell's own among them (a "choose this one" from before a list was drawn again stands for the row it stood for then, and the shell asks first before that row when it is no longer the one on show), and so does a text of the screen, whether the agent wrote it or passed it on. `navigator()` reads all of it on the object the agent handed it, so an object of the agent's own is taken, also one with a field only that object can read. So the model of such an agent is never told more than the agent handed on. Of a screen that was left, or of a command that is over, the navigator looks at nothing, so the app is asked nothing more for words the wearer called off. Looks 61 and 62 had the shell make all of it anew instead, wherever the agent handed a thing on as it got it; looks 63 to 69 each found a way in which that told a model more than its agent had handed on (an empty text overwritten, an action the agent picked swapped for another of its id, a text the agent wrote that was the same as the shell's, and last a "choose this one" made anew that was counted with the row that had come under the cursor), so nothing is made anew now. What that gives up, v0.0.64 does the same: a row may still be offered by its name after the app put another action in the place of the one the agent hands on, in which the row is kept; a rolling item the app took away is offered as handed on; and no new line is written about a row of a list drawn since. A row that is gone from show (the list was drawn as something else, or as a list of another action, whatever a row of the same id is there, or the row was taken off it) is not a row that is kept: the shell's line about it goes and "choose this one" is not counted with it, but an action that still offers it by its name offers it, as on v0.0.64 (looks 70 and 71). The shell says so with the command (`WROTE` on what an agent hears, beside `LEFT`), not with the row, since a list the row was taken off has no "choose this one" to say it with. With it, when the row is kept and not merely gone from show, goes every option built from that very row, whatever it is called by then, and every option built from a row of that id that is kept as it is read now, whatever its action is named, as it is when two actions share the row. A row of that id that is not kept now stays: one another action offers, and one of the list's own action that was kept when the list was drawn and is not any more, as on `main`. The options are found by the names the question already holds, not by asking the row again which it is. Words that fitted an option that went out no longer fit it, so what is left is taken at its word, also where they fitted two and neither was "choose this one". Whether the row gives way to its own name is decided by what the row is after that last look. And words taken at their word are dropped like any other once the command is over. The command is over for a navigator when the lifetime it was given has ended, or when the shell says the screen has changed since it handed the command to that agent, from before anything was read. The shell says so with the command itself (`LEFT` on what the agent hears, which an agent that hands it on to a navigator hands on with it), not with the row, so it holds on a screen with no list too: a navigator the app made is told that as the shell's own is, asks no model then, and reads nothing more of the row. And no model is asked once the command is over, also by a navigator the app made. What the row asks, and what its action asks where the row says nothing of it, are two reads, each made only while the screen is the same; so they are on the side of the action that offers the row by its name, of which nothing is read once the command is over. And where the row on show is no longer the one meant and the action the list had then throws when it is asked whether it is blocked, nothing runs and the glasses say "Not available here"; what it threw is written nowhere. Before the shell says a row that changed at the tap is unavailable, it looks whether the screen and the command are still the same, and says nothing if they are not. It also looks whether anything has come between, by the three ways something can: the wearer did something else (every touch, pick from the menu, hold and leaving of the app reaches the shell at one place, and the shell counts them there: Jarek, 2026-11-28, after looks 64 to 68 had each found one more of them), the shell showed something (a notice the app gave, "Listening"), or the app put a card of its own on the glasses. So the question does not come back once the wearer has picked another action, whether that asked a question of its own, ran and showed nothing, or had the app show its own way of choosing (looks 64, 66 and 67), nor once a double tap asked to leave the app (look 68), and it is not written over a notice or over a card of the app (look 65). The list's action and its name are read with the same care when the answer comes: a list that cannot give its action then has the row the model was asked about asked first. A thing that was not given then and is not given at the answer is the same as it was; one that can be read by the answer is not, and the row is asked first. A label that was not given joins nothing. (All of this care about a read that throws, or that changes the app as it is made, is more than Earshot promises: since E22, of 2026-11-28, what it reads of an app is an answer and not an act, and its promises are for the answers it was given and for what changes while it waits. Looks 45 to 56 of the review of this change were nearly all of reads that act; what they led to stays in, tested, and is not owed.) Every read these comparisons make is taken with the same care: of the other action when the navigator weighs whether the two are one choice (a risk it cannot give leaves them two); of the row and its action when the row is run or a question is tapped (a row that cannot say then what it is called runs nothing, and the glasses say "Not available here"); and of the action's name when a question is to be put, which then cannot be written ("Not available here" again). Nothing the app threw is written anywhere. And what a comparison does not use is not read for it: a tap on a question reads what the row and the action say, not what the row asks or whether the app keeps it to itself; and everything a comparison reads it reads twice over, and both times it must be what was told: so a row that comes to ask first as its name is read, or to say something else as it or its action is asked anything, is asked first. (A read that changes something only the third time round is not looked for, nor a row that would read otherwise only if the action were asked for its rows once more: what runs is the row and the value read before the comparison.) A question about an action with no rows is held to what it said in the same way. What the row under the cursor says is read with that care too, when the question is built, when the answer comes and when a question about it is to be written: a row that cannot say what it is called stops no other command, and a question that would have to name it is not put ("Not available here"). (Look 43 put these reads off until "choose this one" was what was meant, and so compared an action with itself; look 44 found that.) Nor does it give way to a name said outright: which row is under the cursor decides nothing before the model is asked. "Choose this one" and the row by name are one choice for the navigator, so that their votes add up, only when the model is told the same of both and both ask as much, and the navigator sees to that from the options it has just built, not from a second reading of the app (the one thing asked of the app again, by the shell, is the rows of the list as it is drawn now, as said below): the shell tells it only the list's action, that action's name, the row's id, what the row says on the glasses, whether the app keeps the row to itself, and what the action says and hints and what the row asked when it was drawn (each read once, before the model is asked, and kept for the answer; what the app cannot give just then is kept as not given, and fails nothing), and the navigator keeps, for each option, the action and the row it built it from. The option as the model was told it must read as that row of the list would (the label of the list's action and the row as the glasses show it; the text of the option is what is compared, not a label read again), whichever action it was built from, the list's own too: its rows may say something else by now than the list shows. Built from the list's very action, as an action that can be reached or as a rolling item, that is enough. Built from another action that can be reached, the option must also carry the same hint or context, and that action must ask as much before it runs the row (the row's own risk, or else the action's) as the row on show asked when it was drawn, so that a vote split between the two never joins a row that asks first with one that does not. A rolling item of another action is never one choice with it. Nothing more is asked of the app to tell the model the options: not whether an action is blocked, which is an app's own code that may open a screen and is put only to the action a turn is about to run, and not what the rows of the list's action are by now, which an action of a list no screen offers was never asked on `main` and may fail at. Otherwise "choose this one" stays a choice of its own. What the model meant is not lost in the adding. When "choose this one" was chosen by itself, or it gave a vote that was needed to be sure of the row by name (that row's own vote was under the line; a vote of nought is no vote), or it was said in just those words so that no model was asked (v0.0.63; when the same words are the very name of the row as well, the name said outright comes first and runs by name, whether or not the two are one choice; where the same words name anything else as well, another action or another row, two are left and the model is asked, as on `main`), the navigator the shell itself asks tells the shell alone which row of which action that was, what the model was told of it, and what it asked then; it tells the same of a candidate it is not sure of, so a candidate tapped later is that row too (through `NOTE` on what the navigator was handed to hear, a symbol the package does not export: the shell puts it there for every agent, so a `navigator()` the app put among its agents tells the shell the same and its "choose this one" is held to the same row; before look 57 only the shell's own navigator did, and a list put in another order while an app's navigator waited for its model ran whatever row had come under the cursor, where v0.0.64 found the row by its id; what a navigator says of a row it says of the very verdict, or the very candidate, that it gives back, so an answer the app let go says nothing of the next one; and it holds only while that verdict still names the action and the row it named when it was given, so an agent that makes the verdict name something else before it gives it back has that something else run, as on `main`). The shell then runs the row on show just as a tap on that row would, with its being blocked said, provided the row under the cursor is still what the model was asked about (the name of the action and the id of the row, what the row says, what the action says and hints; another action of that name that says the same is the same to the wearer and to the model, as when an app makes its action anew at each draw) and the list has not been drawn again while the shell read that (an app may redraw from what it is read); looked at after each thing it reads, for a change of screen and for a new hold. What then runs is the row as the action has it once the action was asked whether it is blocked, an answer in which an app may change its rows: if that row says something else than the model was told, asks something else than it did when it was drawn, or is kept to itself where it was not when it was drawn (or the other way round), or the action itself says or hints something else than it did (the app put another action of that name in the list's place, or changed the row or the action as it answered), it is asked first. All of that is read before the count of screen changes is looked at for the last time, so a row whose reading changes the screen runs nothing; nor does one whose reading began a new hold, since the command it was said in is over then. The action then looks the row up once more to run it, and the row it finds there is the one that runs, so that row is held to the same: the shell hands `action()` the comparison (`told`, which no app is handed), which reads what the row says, whether it is kept to itself and what it asks just before the app's `run` is called, and when it differs nothing runs and the shell asks first, with what the row says by then. That answer reaches the shell a moment later, so before it asks, and after it has read what it will ask, it looks once more: at the screen, and at whether the command is still the one in hand, since a hold that began meanwhile has the glasses say "Listening". It looks so before every question of this kind, for a row said by name and for a tap too, where `main` looked at the screen alone and before it read the action's name. A tap on such a question is held to what the question said, by the same means, and through the work the action had when the question was put (so an action given other work meanwhile is still held, and the tap runs the work that was there when the wearer was asked). That work is read before the question only of an action `action()` made. Of one it did not make, the work is read at the tap, as on `main`: Earshot can hold such an action to nothing, and reading its work before the wearer has agreed would be new to the app. (Look 43: security asked for the work to be kept from the question on for every action; architecture and app-agnostic asked for `main`'s reads; the second was taken for the actions Earshot cannot hold.) So: the action that runs the row compares what the row and the action say by then with what was on show, and when they differ nothing runs and the shell says the action is unavailable; the wearer picks it again. The shell makes the same comparison itself, at the tap, for an action the app made by hand. A list that was drawn again while the action was asked whether it is blocked may have another row under the cursor, so the row is then asked first as well, though nothing of it has changed; the draw is taken after the shell has closed a list of its own, which draws the screen under it, and is looked at last, after everything of the app was read. An `Action` that `action()` did not make (built by hand from the type, copied, or given another `run`) looks its own row up as it runs, where the shell can hold it to nothing: on a list of such an action "choose this one" always asks first (Jarek, 2026-11-28; it ran at once before, and a row said by name or tapped still does). The shell reads the action's `run` once to tell, before its last look at the screen, and runs the row through the work it read then. A row the action has no more is said to be gone at once, the row on show and the row the model was asked about alike: nothing is left to ask a tap for. A tap on a row reads none of this: it runs the row by its id, as on `main`. When the row on show is no longer that, in any of these, the shell asks first before the row the model was asked about, of the action the list had then, whatever its risk: the vote was for that row, not for the one that came under the cursor, nor for what its name reaches by then. A vote for the row by name that was enough by itself runs as any verdict does, as it can be reached by name then, with its own asking, as on `main`: so do another row, a verdict of an agent the words were passed on to, and a candidate "choose this one" gave no vote to. The list is closed only if the screen has not changed while the shell asked whether what was said is a row of it, and nothing runs when the screen changes again, or a new hold begins, as the list closes, at a row said by name and at a tap alike. For a screen of boxes: the frame on show must tie the gesture to something, and to the same as the frame asked for last does (so a frame asked for and not yet sent holds nothing back when it changes nothing of the gesture); what the screen ties the gesture to now is then read once, by the gesture's name, and run, so an app may tie a gesture to another action without a redraw, as on `main`; a draw reads each binding once for both the menu and the frame's record. The count of screen changes is looked at after the last of these reads. A hold ends with the showing it began on, also when another screen was only opened over it and left. A turn that is being decided ends with its showing too, with one exception since v0.0.46: once its words were handed to an agent of the app, a change of screen no longer calls it off, since that agent may have gone to another screen itself, and what it then says is shown. A touch still calls such a turn off and does nothing else, on whatever screen it comes, as on `main` and as the README says: it ends the lifetime the agent was given, which is the wearer's way to stop it, so the first double tap on a screen that came meanwhile is taken for that and the next one goes back. Until then (while the sound is being heard, or only the model is asked) a change of screen ends the turn and the lifetime it gave out, as before. After it, nothing new starts for the turn, also when the screen came straight back: no further agent is asked, no action is run and no choice offered. Its own card is taken down at the change, or already when a screen leaves (the screen to come may fail to be entered), and a notice or a card that the app or the next screen put up is left alone, then and when the turn ends with nothing to say; what an agent that handled the words says takes its place, as any notice does, and nothing of an answer is read once its turn is no longer the shell's (an agent may end the lifetime it was given itself, done with it, and still be heard), not what kind of answer it is either; an agent's answer is read as it comes: what kind it is, once; then, when the turn takes the answer up a moment later, its kind once more and, only if the turn is still the shell's, what an answer that is handled by then says, as on `main`, so an agent may still put its words in, or take its answer back, between the two. Once what the turn left behind has run, on the screen the words were said on, what kind it is is read again, once, as on `main`, so an agent may still withdraw or change its answer there, a handled one too, also by making it one of none; an answer that was handled and still is says what it says by then, as on both parents, and keeps the words read as it came only when what the turn left behind took its words away. The shell then shows what was said, as both parents do before they read more, and only after that reads what an answer of that kind holds, the action before the target and each once, while the choices of an unsure answer stay on the app's own object and are read when they are listed. After the kind is read, and again after what it holds, the shell looks whether the turn is still its own, and shows and runs nothing more if it is not (a hold that began in that read has the glasses), and whether the screen has changed, and if it has reads and runs nothing more of the answer: the turn ends as one that ended on another screen; once the screen has changed nothing of it is read again, but when the turn ends on the very showing its words were said on (its agent went to another screen and came back): then the answer's kind is read once more, whatever it was before, and, if it is handled by then, what it says, with the same two looks at whose turn it is, and after each a look whether the screen has changed since, also there and back (if it has, it says what it said as it came), and it says nothing if it is not handled then, since nothing else of a turn runs after a change of screen, not after what the turn left behind has run and not after the turn was called off; when an agent that handled the words went to another screen and came back, the screen the words were said on is drawn anew, as it is when the agent stayed, nor is it said when reading it retired the turn. Whether a choice was spoken is noted before anything of the app is read for it. A router tells of a leaving only when a screen left: a jump that could not enter its screen, with every screen still on the path, changed nothing. A turn that ran out of time retires itself alone, never one that began as it ended. A router whose only screen was replaced by one that could not be entered has no screen left: it tells the shell so, and the shell treats it as closed. Whatever calls a turn off (a change of screen before then, a touch, a closed router or the shell's end), what the turn leaves behind may throw: that reaches nobody but as one fixed sentence, as a listener's error does, since it may carry what was heard, so whoever called it off gets no error from it, and a verdict that had come is still run. A turn's lifetime is the shell's to end, not a child of the app's, so the same holds when the app itself ends. What the app throws when it is asked how long a turn may take ends the turn with "Voice did not work" and leaves as a fixed sentence too; a turn is known to the shell before the app is asked anything for it; and no agent is asked once that showing has changed, also when it changed as the app was asked for its context. One press records once: after its recording began, however it ended, that touchpad records nothing more until it is let go, or its lost release is counted, so a second event of the same press starts no recording on the next screen. Such a second event still puts off the moment the release counts as lost, by as long as the app says a hold may be when the event comes, as it always did, so what is said in the press stays out of every other listener. The shell counts every change of screen. After it has asked the app for anything on the way to an act (how long a hold may be, what a tap is bound to, the actions of a screen, whether an action is blocked, its rows, whether it jumps, what to offer instead) it goes on only if the count stands, so a screen opened and left again in between stops the act too. A press turned away for that records nothing until it is let go; the count is looked at once more after the turn before a hold was called off, since what that turn left behind runs then. An action asks once more whether it is blocked, and reads its rows again, just before it does its work; the shell hands it one last question to ask after those (through `unless(action)`, which the package does not export), and the action asks it after it has read its own work and then the row's value from the app, in the order it always read them, and reads its work once, so the work is not done when the screen changed in any of them, and nothing is said about it. `unless` knows only the very object `action()` made, and only while its `run` is the one it was made with: an action an app built by hand, wrapped, copied with another `run`, or given another `run` in place is run through that `run`, as it always was. How much care an action needs (`risk`) is read before the last look at the count too. A draw is dropped when a newer draw began while the app was asked for its view, whether a change of screen or the app itself asked for it, and a draw that is dropped leaves the place the screen is read at untouched: the cursor and the lines are written only once the frame is asked for. A shell that ended while the app was asked for its view draws nothing more; one that ends takes back the frames it asked for and not yet sent, takes no microphone for a hold, and runs no work of an action, also when it ended in the app's last answer before any of these. A swipe reads whether a text follows its end from the copy the shell drew, never from the view the app gave, which the app may have changed since. The transcriber and the model's `choose` are fetched before the last check of the showing and called as the app's own, the model is read only when navigation needs it, and a turn stays the shell's until what it left behind has run, so a screen changed from there calls the turn off like any other, but for a turn whose words an agent of the app already has, which is not called off by a change of screen and may still say what it did, as said above. The shell takes away only what it put up itself: a card an app drew on the glasses stays when the router closes, also one drawn over a question of the shell's. A notice stays when a change of screen calls a turn off (the screen that left may have given it, or the one that came), and it stays to its own time also when it was a hold that the change ended and the press is then let go, as on `main` since v0.0.61: a change of screen takes down only a card the turn itself put up (`#ofTurn`), and a question; a touch that calls a turn off takes the notice with it, as it always did. When the router is closed, a hold, a turn being decided and a question that waits for a tap are called off, a hold records nothing but still keeps what is said in it from every other listener, and the newest frame is taken back if it is not on its way yet; a frame that was taken back does not come back with an overlay: `Glasses` keeps, box by box, what the glasses took, as they took it, and what is on its way, and falls back to those. Taking a frame back only stops what was not sent yet: nothing of an older frame is sent again, no picture is hung, and what was on its way stays where it landed, with nothing sent to cover it. There is one exception, for a call the glasses refused, since a refused call may have landed all the same: a box whose write they refused is written again as the glasses held it, and after a rebuild they refused the page they held is built anew and the pictures they had taken are hung on it again, no other; a picture whose hanging they refused is forgotten as hung, so that when its frame is taken back the picture they had taken before it is hung again. A notice after that is laid over what the glasses hold and taken away from it again. Of each box `Glasses` keeps both what lies under a notice and what the glasses took of it: a box of the newest whole frame comes back whole and as bright as it was when the notice goes, and a box of a frame that never became whole stays as far as the glasses took it. A frame counts as on its way before whoever watches hears that it waits, so it can be taken back from there too. Whoever watches is told of an answer for every call and of an end for every begin, also when the lifetime ended, or the frame was taken back, between the telling and the call: the call is not made, and its answer says it was not taken. A frame taken back while its last picture was on its way is not counted as shown, though the picture landed, and a frame taken back before its first call leaves no note of what lies under a notice. `Glasses` keeps its own copy of a frame, read field by field so that a box an app gives through getters is drawn as before, and the shell lays a text out from the same copy it keeps of it, and the number of a frame goes with its content, so what the glasses count as shown is what they show. The shell reads the boxes and pictures of a `boxes` view the same way before it last checks that the screen is still the one it draws, so a field that opens another screen is never drawn over that screen. Frames are taken back by number, so the shell takes back only its own and a frame an app drew on the glasses itself stays. A frame taken back while it was being sent sends nothing more and still tells of its end; when the router closes, the shell takes back each of its frames that is not whole yet, also when what it calls off throws, and with nothing shown yet it leaves the glasses blank rather than drawing an empty page. A turn's own wait is the shell's: it ends when the shell calls the turn off or the turn ends, and goes on when the app itself ends the lifetime it was given for the turn, so the wearer is still told that no answer came in time, a question belongs to the showing that asked it, and the model is asked nothing once the showing has changed, also when it changed as the app was asked for the rows of an action.
- A notice covers the rows under it. A tap or a swipe while one shows only takes it away: nothing is chosen from
  what cannot be seen. A double tap still goes up and a pick from Even's menu still runs, since neither chooses from
  what the notice covers. This holds until the glasses have taken the notice away, not only until the shell asked
  them to: a notice that has faded but is still on show, because its removal was refused or is on its way, still
  covers its rows. `Glasses` knows which overlay it shows for certain: the one of the last page it was answered in
  full, or none; from the first write of a page with another overlay until that page is answered in full, it does
  not know. A tap or a swipe reaches the page only while it is known to show none, so not while the card is gone
  but the rows it cut are not back. A write the glasses refuse may have landed, so that box is written again,
  whatever it is thought to hold; after a rebuild they refuse, nothing of the page is taken as known, and the next
  page is built, not written into.
- A tap on a list, and a gesture a screen of boxes ties to an action, runs only what the glasses show under it
  (E15). Each frame remembers what a tap and each swipe would run; an empty list's tap would run nothing. The
  glasses are sent a frame box by box and picture by picture, and a list's marker, rows and bright row are boxes of
  their own, so while a frame is being written the glasses show a mix that neither frame is. `Glasses` knows
  whether it shows one whole frame: not from the first drawing call for a frame, noted where every such call to
  the bridge is made, until a page is answered in full. A page laid over what the glasses hold after a frame was taken back does not count as whole when anything of that frame had been written, since the glasses may then show a mix of two; when the frame was taken back before any call for it was made, the glasses still show the whole frame they had, and the page drawn over it counts, unless that frame had already changed what the glasses are noted to hold without a call, as a change under an overlay does; a box asked for again just as it was (compared by all the glasses could show of it: the text as far as they take one, what each height a notice can have would leave of it, drawn as a notice draws it, and a brightness left out as the full one; a text that is the very same is not wrapped for this, nor one the glasses take differently) keeps the note of the frame it is from, so a frame that changed only a picture, or nothing at all, leaves no such trace. A touch counts only while the glasses show one whole frame
  of this screen and that frame would run the same as the newest; otherwise it is dropped, as when the cursor's
  move, a new row or any other redraw is still being written. A frame asked for and not yet sent holds nothing
  back, but while the shell is still asking for it: a tap that comes from one who watches the draws, in the very
  telling of that draw, is dropped. Jarek chose this over letting a tap through when the whole frames agree (2026-11-25): a dropped tap costs
  a second tap, a tap on the wrong row runs the wrong thing.
- A question is answered only once the glasses are known to show that question. A tap or a swipe before that does
  nothing: an older notice may still be what the user sees.
- Holds are handed on untouched; slice 3 takes them.

`earshot/testing` is a stand-in bridge for tests, and a traced frame is what `earshot/sim` reads back as the glasses'
text and menu.

What the simulator showed, which the code follows where it differs from Even's pages:

- A text box takes 999 bytes, on a rebuild and on an update. Even's pages say 1,000 and 2,000 characters. So a
  page of a text holds the rows that fit in those bytes, whole, and the wearer swipes to the rest: a page is never
  cut short in the middle of a row. A swipe or a screenful moves by the rows a page holds, so no row is skipped.
- It reports `foreground` when Even's menu opens and `background` when it closes, so Earshot keeps drawing through
  both and only reports them. Real glasses report a phone's notification on the lens the same way, and a log of
  them showed every `background` come a few seconds after a `foreground`.
- A second create is refused, so a reloaded web view takes its old page over with a rebuild.
- Even's menu opens with its first item chosen and wraps at both ends. It ignores a press while it is closing, and
  taps do not reach the app until it has closed.

A frame can carry up to four pictures, each a box with a key and its data. They sit behind the text and in front of
the input box. The data is sent after the page is built and again only when the key changes, so a new picture rebuilds
nothing; a picture the glasses refuse is tried again like any draw.

An app can watch the draws for its own log: each frame has a number, and `watch` is told when a frame begins and
ends, each call to the glasses with its answer and how long it took, each retry with its wait, and when a frame is
put off: between two rebuilds, or behind a retry. It is handed the very frame the app drew; the glasses draw from a
copy they took first, pictures' bytes included, so nothing a watcher does to it reaches the glasses.

No rebuild starts while the microphone opens: the Even app answers one call at a time, so a rebuild on its way would
hold the microphone back past a short hold. Text still changes in place meanwhile. An app that makes such a call
to the Even app itself says so with `holdRebuilds`.

Still to try on real glasses: how the dimmed page reads behind
the overlay, and which levels to use. It is 1 now.

## Hold and the agent stack (slice 3, built)

Built: the shell owns the hold. It opens the glasses' microphone, records until the release, drops a recording under
half a second or with no sound in it, and gives the rest to the app's transcriber. The words go to the navigator and
then to the app's agents. The navigator asks one question of a model behind one interface; the model built in is
`matchWords`, the offline stand-in (E4), which compares the words with the labels. A double tap calls a command off, a
hold without a release ends after a minute, and an answer that takes over forty-five seconds is given up on. A hold while
a question is up calls the question off. A hold whose screen changes under it ends there, before the release: what it
heard was for a screen that is gone, so it lets go of the microphone and takes "Listening" away at once, and nothing
says the glasses listen while they do not, or hides that they do. The same press starts no other hold. Leaving the
app ends the hold and what still waits on its words. The glasses' state is one of three, kept beside them: in front,
covered, or left. In front, a `foreground` means something covers the app and a `background` that the app is left;
covered, a `background` means what covered the app went away, and the app is in front again; left, a `foreground`
means the wearer came back. An exit leaves for good. What covers the app is Even's menu or a phone's notification,
and its going away ends nothing. The log notes only the leaving and coming back, not a cover's coming and going, so a
cover is never taken for a clean end of the app; a covered hold that a new press replaced is logged as called off. While something
covers the app the wearer may lift the finger, and the glasses give that release to the cover, not to the app. So a
hold that something covered, or that began under it, records on to its release, and the shell asks for the
microphone again as the cover goes, since the phone may have suspended the app under it. It is sent only at a
release that names the touchpad its press named; a release that names none (`unknown`) can be of any touchpad. A
hold whose press named none cannot be followed through a cover at all: it ends as the cover goes, and the shell lets go
of the touchpads, as before (E14). The real glasses name the touchpad of a press: a log of them showed each touch
event carry its source. It is dropped at any other touch, at a release that does not name its
touchpad, or at its longest length. A press that drops it starts a new hold, and the microphone stays open from the
old hold to the new one, so the first word is not lost; any other touch that drops it does nothing more, but
a pick from Even's menu, which is handled as when nothing covers the app. Only a
release or a new press naming that same touchpad shows that its finger was lifted: a tap or a swipe does not say
where it was made, and a release that names none could be of any: while another touchpad is in doubt, such a release
drops the hold on show and lets go of nothing. A fresh press of a touchpad in doubt ends the doubt,
as it names that touchpad, and starts a hold of its own, unless a hold of another touchpad that nothing covered
records: then it starts nothing, as any press made while another touchpad records; a touchpad that named none is never in doubt, since
its hold ends as the cover goes. Until one comes, or what covered the app goes away while no hold records, the listeners hear
nothing. The shell keeps this for each touchpad on its own, through any number of covers. A second hold event of a
touchpad still down is that press only while nothing covers the app and no cover came or went since it was pressed,
also after a change of screen ended its hold. Otherwise it is a new press: the glasses send one hold event for each press (a log of them
showed none sent again, even in a hold of five minutes), and a cover may have kept the release of the first. A press made while another
touchpad records starts nothing, and nor does a second event of it, unless a cover reached that recording: then the
press is new and replaces it, under the cover or after it. While a cover is up or a covered hold records, or for a
touchpad that was down when a cover came or went, a release that names a touchpad not down, which Earshot would take
for one that named none, lets go of nothing, and drops a covered hold; while a cover is up or a covered hold records,
so does a release that names none. A release that names none and so drops a hold leaves its touchpad held, and the
next hold event of it is a new press. A covered hold is not sent at a release that comes after its longest length,
though the shell has not ended it yet, since the phone may hold timers back; the time is that of a clock the
device's time setting does not move. A cover going away after that time drops the hold, lets go of the touchpads as when no
hold records, and asks nothing of the microphone; nor does an open asked for before go on for a hold past that time.
The doubt of a touchpad runs out on the same clock, also before the shell's own timer for it runs. While
something covers the app, no tap, swipe or double tap calls off a command being decided either: a double tap there
may be the wearer dismissing a notification. A pick from Even's menu or a hold calls it off, as before. While something covers the app no tap, swipe or double tap
acts on what the app shows (E15), but one drops a covered hold. A pick from Even's menu, the cover itself, is not held
back: after it drops a covered hold, it is handled as when nothing covers the app, so a pick while a question is up
or a command is decided calls that off and runs nothing, as before. Whether the app is in front, covered or left is
kept beside the glasses from their first event, so a shell that begins while something covers the app knows it.
For as long as
a hold records, "Listening" is what the shell has the glasses show, and nothing is drawn over it: a hold that cannot
go on ends and lets go of the microphone, and a notice in that time is written as a line
under it, for the notice's own time, and is shown on for what is left of that time when the hold ends by a change of screen: once the next screen is on show, and only if nothing newer was shown since the old one was left, so a notice the next screen gives as it is entered is the one that stays. So does whatever the shell came to show while the hold was being ended (a notice given as the microphone closed, the "Listening" of a hold that began just then): its card is not taken away and nothing is carried over it. Nor is a notice carried over a card that is not the shell's, which the next screen put on the glasses itself. And when the time of a notice is up, the shell takes away only a card that is still its own: one the app has put up since stays. What is kept is the time at which the notice ends, as it was set when the notice was given, and what it has left is counted when it is shown, at the move as at the leave: a next screen that took long to enter, or one that came only after another could not be entered, shows it for less, or not at all. The microphone opens at the press, before the glasses have drawn anything, so that the first word is not lost.
This is of what the shell asks for, not of what the glasses have drawn: a write they refuse is asked again, and
until it lands the hold records with "Listening" not yet on show. Ending such a hold after a few seconds was built and
taken out again: whether the glasses have drawn a text cannot be told surely from here (a write may be slow, refused,
left out as unchanged, or land though refused), and each way of judging it that was tried ended some hold wrongly or let
one go on.

After each wait (for the transcriber, for the navigator's model, for an agent, for an action that runs) the shell
runs nothing and asks no further agent unless the command, the screen and the target are still the ones it began
with: an answer that was for another screen is dropped. It may still say what was already done or tried (what an
agent that handled the words has to say, why an action that ran could not finish). When an action finishes after
the screen changed, it draws the screen on show again. When an agent has handled the words, the showing the turn
began on is drawn again if the turn ends on it, also after the agent went elsewhere and came back; where the turn
ends on another showing, only what the agent says is shown, and that screen is asked for nothing more.

Not built yet, and belonging to the next slice: Jev as the model, the rolling queue of items, context and its
compaction, and the default transports.

The design it follows:

Hold always opens the mic. Earshot owns the hold, the recording and the checks for a recording that is too short or
silent. The hold is one trigger of this path; a wake word can be a second (below). Release sends the audio to a
transcriber, `(audio) => text`, and the words show briefly as heard. The Even SDK gives an app the raw microphone
only: the "Hey Even" wake word and Even's assistant screen are closed to apps, so Earshot draws its own listening and
heard lines.

### The voice overlay

The same in every app, so a user learns it once. During a hold, and while the words are shown and decided on, Earshot
lowers the brightness of the page's text in place and draws a card along the bottom, like a notification: a rounded
border of box-drawing characters around up to three lines (listening, the words heard, and what went wrong). The card
grows with its lines. Each box of the page keeps only its lines above the card, cut where the glasses would wrap them.
When it is done the page comes back. Nothing is rebuilt, so nothing flickers.

- The display has no fill: black is see-through. No box can hide what is behind it, so the page gives up the card's
  rows, and dimming sets the rest back. A picture of the page under the card still shows.
- The overlay and its words are Earshot's. Everything else on the page is the app's.

The words go down a stack of agents; each answers with a verdict:

- **sure**: this action, this target. Safe actions run; `confirm` actions ask first.
- **unsure**: these few candidates. They are shown as a list to tap.
- **not mine**: the next agent in the stack gets the words.

Built since: the person can turn the navigator's choice down. The model's pick is a guess, and words meant for an
agent are lost if the only answers to its question are yes and no. When the app names what its agents do with the
words (`instead`, a few words for the glasses: "Keep as a note") and has an agent after the navigator:

- A question the navigator raised gains a third line, "Swipe: Keep as a note". A tap still confirms and a double tap
  still drops it; a swipe either way starts a turn of the agents alone, with the same words and recording. Nothing is
  transcribed or asked of the model again.
- The list of candidates gains it as the last row.
- Only the navigator's choices: a question a touch raised has no words, and an agent's own question is the app's.
  A sure choice that needs no tap has run by then.
- The card holds three lines, so a question that wraps pushes the swipe's line out; the swipe still works.
- A question is answered by touch only: a tap, a swipe or a double tap. A hold calls it off and listens anew, as it
  always has. The question is there because the model's pick is a guess, so a second guess never answers it, neither
  to confirm nor to hand the words on, which in an app can be a write as well. It is the shell's question, not an
  input of a screen (E9), and what a swipe does is what saying the words again does when the navigator passes them.

The navigator is first in the stack. Apps add their own agents after it, for example one that sends the words as a
message. A stronger agent gets three tools: read the screen's text, list the actions, run one.

An offline navigator that matches words stands in for the model in tests and demos only (E4). In an app one thing
is matched in front of the model: words that are exactly one option's text are that option (below). Everything
else is the model's to decide.

## Jev navigator (slice 4, built)

Built: the one question with its system set and rolling set, going back and going home as actions of the router,
context with its two limits and its compaction, the thresholds that turn the model's chances into a verdict, and the
three OpenRouter transports, and the relay that holds the developer's key. The numbers are first guesses: sure from 0.7, a candidate from 0.15, at most
three candidates, 1,200 characters an item, 240,000 a question, five seconds of stillness.

Tried live on 2026-11-20 with `typesafe/jev-1.14`: an answer in about 0.2 seconds, the wanted option on 12 of 12 test
phrases, each sure pick at 0.82 or more, and 24 questions for $0.0006. Speech-to-text and compaction answered
correctly in form; the relay has not been tried from inside the Even app.

Tried live the same day through the relay as a Cloudflare Worker: a Jev question in about 0.35 seconds end to end,
and eleven seconds of recorded speech turned into the right words in 1.7 seconds.

The design it follows:

Jev answers typed questions with a typed answer and a probability, in well under a second. Jev decides every hold whose words are
not exactly one option's text, in one question that offers everything the user could mean: a system set and a rolling set. Navigation needs no generated
text, so Jev is enough.

- **The system set** is always offered: Earshot's standard options, then the actions of the screen and the app, in
  the app's order.
- **The standard options** are the same in every app: back, home, "not a navigation command" and "none of these".
  - Back and home are ordinary actions the router supplies, so touch reaches them too (E3) and an app replaces one by
    declaring an action with its id. Back at the home screen is blocked and says so.
  - "Not a navigation command" is the navigator's **not mine**: the words go to the next agent in the stack. The app
    gives the option its text, saying what its other agents take, for example "a message to send". It is offered only
    when the app has another agent.
  - "None of these" means the user asked to go somewhere that is not offered. It stops there with "No match", so a
    navigation command is never handed to another agent as if it were a message.
- **The rolling set** is a first in, first out queue of items the app adds, each an action with one of its targets,
  for example "open" with one conversation. Adding an item already in the queue makes it the newest. The queue
  belongs to the app, not a screen, so an item can be picked from any screen.
- **Jev takes 255 options a question.** The rolling set holds 255 less the system set; when it is full the oldest
  item leaves. Touch still reaches an item that left (E3).

- The thresholds that turn probabilities into verdicts live with the navigator. `SURE_AT` is exported, and each
  option names the action and the target it would run: an app that wraps the model, to weigh its answer or to note
  what was decided, then tells options apart by id and draws the line where the navigator does, with neither the
  options' words nor the number repeated in the app. An option that counts toward another names it (`same`), so
  that a wrapper can add the two up before the navigator does and comes to the verdict the navigator will.
- An option said by its very words is chosen without asking the model. Speech-to-text writes a sentence ("Go
  back!"), and with the capital and the mark the model is at times no longer sure of what was plainly said. Case and
  punctuation apart, the words must be the whole text of one option, or of an action alone without the words that
  say it shows a list, and of one option only: words that fit two go to the model, but for the one case where they fit "choose this one" (an app may give it any words) and, by its name, the very row that stands for: then they are that row by name, unless the app keeps that row to itself: then two are left, and the model is asked. An option that counts toward
  another runs that other. The navigator's own two answers are never taken this way.
- Two options that would do the same thing are one choice. The shell's "choose this one" stands for the row under
  the cursor, which the question also offers by name. Both are put to the model, since each is how a person may
  say it, and the chance of the first is added to the second before anything is compared. The row by name is
  what runs when its own vote was enough. When the vote for "choose this one" was needed, or it was chosen by itself, the row on show runs, as at a tap, whether the shell's own navigator was asked or one the app put among its agents; when that row is no longer on show, the
  row the model was asked about is asked first. The two are joined only when the model is told the same of both and both ask as much, which the navigator sees from the options it built; no hint and an empty hint tell the model the same, and are the same when the row is run. A row by name built from the list's very action is joined whatever it asks by now: it is the same row, and what it asks is looked at again when it runs, where a row that asks something else than it did when the list was drawn is asked first. A list the shell made itself (of candidates, of an action's targets, of more actions) closes when a
  row of it is chosen, by a tap, by "choose this one" or by the row's name: the shell keeps, for each such list,
  what its rows run, and closes the list before a verdict runs one of them. Going back is left to close the list
  by itself. So on its list of an action's targets the two are the same and are joined as well; on the other two
  a row is not offered under the list's own action, and nothing is joined.
- Private targets never enter the rolling set (E6) and are picked by touch.

### Context

An app improves the navigator's picks with context, all optional:

- a screen: what is on it now;
- an action: a hint of when to pick it;
- a rolling item: anything that tells it from the others, for example the latest text of a conversation. An item
  with no text is offered with its action's hint, as a choice on the screen is: from another screen its name
  alone would say nothing of what it does.

The app hands Earshot the text whenever it changes, at any length. Earshot makes it fit:

- **Two limits, in characters.** One per item, and one for a whole question.
- **Per item, by compaction.** Text over the item limit is compacted at once, in the background, each item on its
  own. Until the compaction is back, and whenever it fails, the item's last characters are used. A hold never waits.
- **Text that changed while it was being compacted** drops that result and starts again once it has settled, so text
  that is still streaming is not compacted on every change.
- **Per question, by age.** The system set's text is counted first. When the rolling items pass what is left of the
  question limit, the oldest send their name only. Nothing is compacted for this limit.
- A private target sends neither name nor context, and is never compacted (E6).
- Context is untrusted text. It can change which target is picked; it never skips a `confirm`.
- Compaction sends an item's text to the compaction transport when the text changes, before any hold. An app that
  must keep text on the device gives no context for it, or supplies its own transport.
- Later: drill-down. When a few targets are close, the navigator asks again with a longer piece of only their text.
  Each step is one more typed question, so the model still writes no text.

### Transports and keys

Three transports, each one interface an app can replace: the transcriber, the navigator's model and, for apps that
use it, compaction. Earshot ships all three for OpenRouter, paid by the developer: no user signs in.

- **The key cannot be in the app.** An app is web files on the user's phone; anyone can read them, and the key
  travels in every request. So the key stays on a server of the developer's, the relay, and the app calls the relay.
- **Earshot ships the relay** as one function on web standards, request in and response out. Its Node server uses
  the `ws` package for live speech.
  It runs unchanged on Node, where Earshot also ships a server and a command, and as a Cloudflare Worker, Deno or
  Bun. Earshot is tied to none of them.
- **The relay waits just under what the app waits.** Ten seconds for a question or a shortening, where the app
  waits twelve; twenty-eight for speech, where it waits thirty for each part of a recording. A slow upstream is then
  the relay's own answer, and a long part is not cut off early.
- **An upstream's error comes back as its status alone.** An upstream may quote the request in the text of its
  error, and the request holds what the user said. So that text never passes the relay: it would land wherever an
  app shows or records an error. The app's transports read only the status.
- **The developer can name the calls.** `calls` lists which of speech, decide and compact the relay forwards; the
  others are refused as a path it does not know, before the request is read. Unset, it forwards all three. It may
  also name `logs`, the relay's own call (Log, below). A name it does not know makes no relay (E14), and the error
  does not repeat what was typed.
- **Settings that make no relay stop a host, each in its own way.** The Node server does not start, and prints
  why. A Worker has no start to refuse: it is asked for a relay on every request. So the example's Worker catches
  what `relay` throws, writes it to its log, and answers with `notSetUp`: 501 to any page, and the first check a
  browser makes as a relay answers it. An uncaught throw would be the runtime's own error page, which a web view
  cannot read, so the app would take a relay that is not set up for a lost connection. The answer does not say
  which setting is wrong. It is 501 and not 503, so that it can be told from an upstream that is busy: waiting
  does not help, and the app's transport says that voice is off.
- **Its two hosts are one server.** The Node server and the example's Worker only hand requests to `relay`, and
  read their settings through `relayOptions`, whose type names every setting a host must pass. A setting or a
  feature of one is in the other in the same change. One table of calls
  runs against both and their answers must match. Only where a host listens (`PORT`, `HOST`) is its own, and for
  live speech how it takes and opens a WebSocket (below).
- **A long recording goes in parts.** Over a minute, the transcriber cuts it at its quietest moment near each minute
  and joins the words, so each part fits the relay's four megabytes.
- **A request ends with its turn.** The shell hands the transcriber and the model the lifetime of the command; the
  OpenRouter transports abort with it, and an error carries the status of its own request.
- **It forwards little.** Only the three calls, only the models the developer lists, only the fields Earshot sends,
  and nothing over a size limit. A stranger who finds the address of a relay with no secret gets those three calls,
  not a general key; of a relay with a secret, nothing (below).
- **It does not know one user from another.** The developer sets a spending limit on the key at OpenRouter; that
  is the most a stranger can cost, and when it is reached voice is off for everyone until it resets. A limit for
  each user is the next step, when an app needs it.
- The app names the relay as its host (E2), and the developer names the relay's upstream. Earshot holds no address
  of its own, in the app or in the relay, and the store check holds the app to its whitelist.
- An app with its own back end plugs in its own transports, and then its audio and context go only there.
- Built first, then deleted: sign-in with the user's own OpenRouter account (OAuth PKCE), so that the user paid. It
  was the wrong default: the cost is the developer's.

### When it goes wrong

One typed list of failures, each with default glasses text an app can override. Touch still reaches everything (E3).

| Situation                                      | User sees                    | Earshot does                             |
| ---------------------------------------------- | ---------------------------- | ---------------------------------------- |
| Offline, or no answer in time                  | A short reason               | Drops the hold                           |
| Relay refused, out of credit or not set up     | "Voice is off for now", once | Stops calling for a while; no retry loop |
| Rate limited, busy                             | A short reason, once         | Stops calling for a while; no retry loop |
| Nothing heard, or too short                    | "Didn't catch that"          | Sends nothing                            |
| The wake phrase, then no words                 | Nothing                      | Listens for the phrase again             |
| Unsure                                         | The few candidates, to tap   |                                          |
| None of these                                  | "No match"                   | Stops; the words go to no other agent    |
| Not a navigation command                       | What the next agent shows    | Passes the words to the next agent       |
| The screen changed while listening             | A notice of the app, if any  | Ends the hold; drops what was said       |
| The screen changed while deciding              | A notice of the app, if any  | Drops the verdict; asks no further agent |
| An agent handled the words, on another screen  | What the agent says, if any  | Nothing more: the work is done           |
| The target left, or the action is blocked      | The reason                   | Reports it (E5)                          |
| Too many targets, or too much context          | Nothing                      | Trims to the cap                         |
| The model names an option that was not offered | "No match"                   | Treats it as unknown                     |

## Contextual navigation (built in part)

Voice must be able to do everything touch can, in any app, without the app writing voice code. Today it cannot: a
`boxes` view takes raw touches in its own code, which the navigator never sees. The rule that closes this is E9:
**every input a screen takes is an action.** A screen declares its actions; Earshot derives the tap, the row a swipe
lands on, Even's menu and the navigator's options from that one list. A screen then has no input voice cannot reach,
and one check can prove it for any screen.

- **Three sets per hold**, as now: the system's, the screen's, and the app's with the rolling queue. The system set
  grows from back and home to what every screen with more text than fits needs: scroll up, scroll down, top, latest.
- **The item under the cursor** goes to the model as context, so "pin this" and "open it" mean something.
- **A submenu is one sentence.** An action that opens a list of further actions offers those to the model too, so
  what takes three steps by touch is said once.
- **States inside a screen** change its action list, never the drawing of Even's menu: an action that does not apply
  right now is blocked and says why. A menu that is redrawn can freeze the glasses for seconds.
- Press and hold belongs to Earshot on every screen: it is the microphone. An app's own hold gesture moves to the
  menu and to voice.

Built: a `boxes` view binds a tap and each swipe to an action (`on`), and takes no raw input; those actions go to the
model and stay out of Even's menu. A gesture bound to one target of an action is the screen's own way to that target:
the model is offered the action's other targets too, and reaching those by touch is the screen's to see to, with a
gesture for the whole action or a cursor of its own. Everything else a test proves for any screen (E3): touch alone
runs every action, on each of its targets, through a row, a gesture, Even's menu or the list behind "More…". The shell
adds its own for what its views do by touch: scroll a long text, move a list's cursor, choose the row under it. The
row under the cursor goes to the model as context unless it is private. A pick from Even's menu is ignored while the
glasses still show another screen's menu. While a command is being decided, a touch only calls it off, save a tap, swipe or
double tap while something covers the app (see the hold section): an agent's
pending work ends with the turn's lifetime, and a new hold starts over. A submenu is one sentence: an action with
targets is offered to the model once for each target that is not private, named "action: target", and an action with a
single target is offered only as that. Beside its targets the action alone is offered as "action (show the list)":
against the real model, "use opus" split 54 to 43 between "Model" and "Model: Opus" and neither was sure; with the
list named, the target wins. A target that is also a rolling item is offered once, with the item's context.

### Double tap goes up (E10)

Jarek, 2026-11-21: double tap is the glasses' way out, so it goes up, in every Earshot app. With voice a user jumps
from anywhere to anywhere; if each jump were pushed, the way out would grow with every place visited and nobody could
say where a double tap lands.

- The router's stack is the path from home to the screen on show. `open` adds a child. `jump(...path)` makes the
  path under home the one given, keeps the screens it shares with the old path (they neither leave nor enter), and
  leaves the rest.
- The shell runs a from-anywhere action as a jump: an action of the app, and a rolling item picked on a screen that
  does not offer its action. While it runs, each `open` is the next step of the path from home, so an app cannot
  pile up history by accident. An action that opens nothing leaves the path alone.
- What is lost: a gesture that returns to where a jump came from. Saying its name does that.
- Known: the jump lasts until the action's promise settles, so a child opened by another input in that time is
  taken for a step of the jump.

## Listening (slice 5, built)

The microphone is open while anything listens. A hold is one listener; an app that hears for longer is another.

- `glasses.listen(hear)` adds a listener and returns what removes it. The first one opens the glasses' microphone and
  the last one closes it, so no caller opens or closes it for another.
- Each piece of sound comes with who the Even app says spoke: `self`, `other` or `unknown`. Even makes no promise
  about that guess, and the phone's microphone gives `unknown`.
- A hold has the microphone to itself. A listener hears a sound exactly when no touchpad is held down, whenever it
  joined and whichever touchpads were pressed meanwhile; so a voice command is never part of what an app is listening
  to, and a hold starts without waiting when the microphone is already open. The hold asks for the microphone only
  while it records, so a touchpad held with no voice set up and nothing listening asks nothing of it: called off, or past its longest length, it still keeps the listeners from hearing until the
  release, and no longer keeps the microphone open by itself. It is told of a refused open by a way of its own, so
  news meant for others, such as the close a departing listener asked for, cannot fail it. Only the shell can take it: the way in is not part of the public API. A hold whose microphone did not
  open still keeps the listeners from hearing until its release, and so does one that was called off or reached its
  longest length. A release can be lost, and a session must not go deaf for it: the listeners hear again after twice
  the longest hold, when the app is left, or when what covered the app goes away while no hold records. The
  touchpad of a hold that something covered counts as let go only at a release or a new press that names it, or
  twice its longest length after a cover last reached a hold of it; the press's own deadline does not end that
  sooner.
- An open that is refused with no sound since it was asked for leaves the microphone taken for closed, also when it
  was taken for open before: the phone may have stopped capture without a word. A hold is told of a refusal only for
  an open asked for since it wanted the microphone; an older one that is refused is asked again at once, for it, while
  the hold still wants the microphone; otherwise the retry waits as for any refusal, also when the hold stops
  wanting the microphone or lets it go while a retry for a listener waits. An open refused with no sound since it was
  asked for is reported as the microphone not open, also when nothing wants it any more; its close is still asked for then.
- When the phone suspends the app, capture stops and nothing says so. So each listener has a time without sound after
  which Earshot takes the microphone for closed and asks for it again: three seconds unless it says otherwise (from
  half a second to a day, or never). Only those that hear now count, and the time is worked out again whenever they change.
  The shortest time among them counts. A hold has no such time, so silence never makes Earshot ask again during a
  hold, also while an app listens. When the microphone refuses to open for a hold, the shell says so and ends the recording; the
  microphone is asked again only while something still wants it, a listener or a new hold. And a hold asks for the microphone once
  as it starts to record, open or not: after a suspension Earshot may still take a dead microphone for open, and the
  simulator answers `true` to a second open.
- The microphone is one small machine, in `src/glasses/mic.ts`. It knows two things: whether capture may be on (an
  open was asked for and no close has been answered since), and whether it takes the microphone for open. A
  microphone Earshot never asked for is not its to close: an app that opened the phone's microphone itself keeps it.
  It makes one call at a time and looks again after each answer, so a close on its way is answered before the next
  open is asked. An open that is refused, and a close that fails to go through, is asked again after 0.5, 1, 2 and
  then 4 seconds. A close is done when it is answered, whatever the answer: Even's simulator answers `true` to an open
  and `false` to a close that worked. A simulator test holds that, and the stand-in bridge answers the same. Its
  timers are its own, so a close that fails as the app ends is still asked again, five times in all, and then no
  more. An open that was asked for and not yet answered as the app ends is owed a close too. So a microphone Earshot
  opened is closed once nothing listens, in whatever order the opens, the closes and the glasses' answers to them
  came: a test tries them in random orders.
- Sound that arrives is proof the microphone is on, whatever a call answered: a refused try to get it back fails
  nothing that is hearing, and capture that proves to be on with nobody listening is closed. A sound is handed out
  before its news is told, and only to those who were to hear it when it came.
- `micOpen` says whether Earshot takes it for open; `onMic` is told each change in the order it happened, and `false`
  again each time an open is refused while something wants the microphone and no sound came since it was asked for
  (sound shows that it is open); one refused after the last hold or
  listener that wanted it went is told only when the microphone was taken for open. False means not hearing, which silence alone can make it: the sure sign that the
  glasses' microphone is closed is the promise of the function that stopped the last listener. A microphone that
  opens after the last listener left is closed and not told of.
- `micLeftOn` says that a close failed while nothing wanted the microphone, so it may still be on; `onMicLeftOn` is
  told each change. It is true from that failed close until a close goes through or something wants the microphone
  again, and it is the one sign of a failed close an app gets after a hold. Earshot goes on asking for the close;
  what the user is told is the app's.
- Each sound says whether there was a break before it in what that listener heard (`gap`): the first sound, the
  first after a hold, the first after the microphone was closed, opened or asked for again.
- The function that stops a listener gives a promise that is kept when the machine is calm: nothing asked, nothing
  owed, looked at again after anything an app was told. Every open Earshot asked for is owed a close once nothing
  listens, whatever was answered, since capture may have begun. After that close the microphone is not Earshot's, and
  sound from one the app opened itself is left alone.
- A sound that follows a new request for the microphone is marked as after a break once: at the request, or at the
  answer when nothing was heard in between.
- Each listener gets its own copy of a sound. A listener that throws stops nothing. Earshot reports that one threw
  and not what, to the page's error reporting or the console, since the error may carry what was heard.
- A hold ends at the release of the touchpad that was held. A release that names another, or none when the hold
  named one, does not end it: it would let the rest of a command reach the app's listeners. A hold that something
  covered is the exception: such a release drops its recording, since its own release may be lost, while its
  touchpad still keeps the listeners from hearing until a release or a press names it, or twice its longest length
  has passed since a cover last reached a hold of it. So is a release that names none while a touchpad other than
  the hold's is in doubt: it drops the hold on show, covered or not.

Still to try on real glasses: whether sound keeps arriving while nobody speaks, whether asking for an open
microphone again is harmless, and whether a hold and its release always name the same touchpad. If the glasses send nothing in silence, a lasting listener asks again every three
seconds of it.

## Live speech (slice 6, built)

Words while they are said. A hold's recording is sent when it is finished; an app that listens for longer wants the
words as they come.

- One interface, `LiveSpeech`: `start(life, heard, told)` gives back the function that takes each sound, and tells of
  turns. A turn has an id, its words so far, whether it is final, whether it was cut, and who spoke most of it. It is
  told again as it grows. `told` hears `down`, `on` and `refused`, and nothing while all is well.
- A turn is `cut` when the sound or the line ended it and not the speaker, so an app that scores or files whole
  sentences can tell half of one.
- Nothing is told once the lifetime has ended, also when the listener ended it while being told: a turn that was
  growing then stays as it was last told (E7).
- `scriptedLive` is the offline stand-in (E4), driven by the amount of sound alone, so a test needs no clock. Each
  start plays the lines from the first, so two listeners on one script do not take each other's lines. Where the
  real transport draws a line, the stand-in draws the same one: a break ends the turn and nothing from before it
  counts towards the next word, the speaker is whoever spoke most of the turn's sound, and the listener is told
  after the sound is taken in. Once its last line is said it takes no more sound. The example's Listen screen shows
  its turns, a growing one with three dots after it.
- `fluxLive` (`src/flux`, the second folder that may open a connection, E2) is the transport: sound to the
  developer's relay over one WebSocket, and Deepgram Flux's turns back. Flux decides where a turn ends, so Earshot
  cuts nothing by pauses. The relay is named with `https`, or is on the same device, and by its address alone: the
  line carries the secret, so it is opened at the address that was checked, never at the text that was given.

The line, as states:

| State      | It is                                  | Leaves when                                                         |
| ---------- | -------------------------------------- | ------------------------------------------------------------------- |
| Idle       | No line. Nothing is held               | A sound comes: it is held, and a line is opened                     |
| Connecting | A line asked for; sound is held        | Flux says `Connected`: the held sound goes first. Ten seconds: lost |
| Live       | Sound goes out as it comes             | Ten seconds with no sound: closed, back to idle. A drop: lost       |
| Waiting    | No line, after a loss; sound is held   | Half a second, then double, up to eight: a line, if sound is held   |
| Refused    | The relay closed with 4400, 4401, 4403 | Never: nothing is sent or held until the app starts again           |

- A line still connecting when quiet comes with nothing left to send (what it held went stale) is lost as well, so
  the app hears `down`.
- A line that closes while the lifetime goes on ends the turn that was growing, as final and cut, with the words it
  had. The transport numbers the turns itself, one by one and on across lines: the upstream's number only says
  which turn of its line a message is about. A message about a turn before the newest of its line is not taken, nor
  one numbered with anything but a count (a fraction, a negative, a number too large to count with), so no number
  the upstream sends can hide the turns of the next line. Nor is a turn taken whose number is more than 2^32 ahead of the newest turn of its line (of nothing, at a line's start), so a number gone wild does not become the newest of its line. Two things are promised about the upstream's numbers (Jarek, 2026-11-24, "Two promises only"): an upstream that counts its turns from 0, one by one, as Flux does, has every turn told as its words change and when it ends, under one id (a message that changes neither the words nor the speaker of a growing turn is not told again, and a message with no words is not taken, so a turn whose end carries none is told as cut when the next turn begins, as it always was); and no number it sends can keep the turns of a later line from being told. What else an upstream that sends wild numbers gets is not promised, and is not held to what the transport did when it made its ids from those numbers: that was an accident of its arithmetic, and six rounds of review showed that every simple rule differs from it somewhere near 2^32 or 2^53.
- While the line is up, sound goes out as it comes. Only sound that cannot be sent yet is held: the last ten
  seconds of it, to the sample, in memory of its own (a long piece is copied, not kept whole), and let go of when the
  lifetime ends. It is sent however long the line was away, unless the app set `staleMs`: then sound held longer is
  dropped, before the transport decides whether to open a line again or to stay awake; so is sound whose age
  cannot be told because the clock went back. A transcript wants the late
  words; a command does not. The example's Listen screen sets three seconds.
- A break in the sound ends the turn that was growing, as cut, and what follows goes on a new line: on one line Flux
  would join the words on either side of a hold. The transport learns of a break from the first sound after it.
  Sound it still holds then, from before the break, is let go; sound that went out during the break, because the
  line came up meanwhile, went out on a line that the break now closes. So no line ever carries both sides. The stand-in cuts at a break too, so an app tested on it sees what it will get.
- **What the transport holds and hands over is its own.** Held sound is a copy of exactly what is held, so an app
  may reuse its buffer. A turn handed to the listener is a copy too. Sound that was held gets the whole quiet time
  from the moment it goes out, so its words are still heard.
- **A listener's failure says nothing of what was heard.** Turns and changes are handed over the way the microphone
  hands over sound: if the listener throws, or its promise fails, one fixed sentence is reported and the words stay
  out of it. The stand-in does the same.
- **What ending cannot take back.** Ending the lifetime closes the line and lets go of held sound, but sound the
  browser had already taken for the line may still be sent before the close: a page cannot cancel it.
- **Sound that comes while a line is closing is held**, not handed to a socket that would drop it, and goes out
  on the next line.
- **A line that cannot even be opened is a line lost.** If the browser refuses to make the socket, the transport
  says `down` and tries again as after any loss; nothing is thrown at the app's microphone listener.
- **Its socket and its clock are its own.** Tests hand in their own through `fluxOver`, which the package does not
  export; an app gets `fluxLive` and its three settings.
- **The app is told last.** Every step of the transport (a sound, a message, a close, a timer) first settles its own
  state and only then tells the listener of turns and changes, in order. A listener may feed sound or end the
  lifetime from inside its callback and finds the transport as the callback describes it. The stand-in moves on to
  its next line before it tells of a final turn, for the same reason.
- Sound goes out a second at a time at most, whatever size the glasses hand over, so the relay's limit on one piece
  is never met by a well-behaved app. A line whose sound is not getting out (thirty seconds of it queued, looked at
  before each second that goes out) counts as lost, and the rest of the piece is held.
- The speaker of a turn is whoever the glasses named for most of the stretch of sound Flux says the turn came from.
  The transport keeps who spoke only for sound no finished turn has covered.
- The first tests ran on what Flux really sent: 90 messages recorded on 2026-11-23 from 21 seconds of synthetic
  speech, kept as `src/flux/recorded.jsonl`.

### The relay's part

- One path, `/api/v1/live`, a WebSocket. The caller's first message is a greeting: the secret, the model, and the
  few settings the relay lists. The relay checks them, opens the upstream with the developer's key, and from then on
  passes sound up and text down. Nothing else the caller says is passed on.
- It closes with a code of its own: 4400 for no proper greeting in three seconds, 4401 for a wrong secret, 4403 for
  a model nobody listed, 4502 when the upstream does not open in five seconds or goes, and 1009 for a message of the
  caller's over 64 kilobytes, sound or text, counted in bytes on both hosts (one of the upstream's that size ends
  the line with 4502). The first three are for good; the transport tries again after any other.
- **The sound stays out of training.** The relay adds Deepgram's `mip_opt_out` to every line itself, so no caller
  can leave it out or turn it off.
- **The secret is required.** Live speech is billed by the minute and the provider offers no limit to set, so no
  relay is made with a live upstream and a secret under sixteen characters, or over 1,024 as a greeting writes it
  (a sign JSON must escape counts for six), which no greeting could carry. The relay itself refuses, so a host that
  builds its options by hand cannot skip the check. The secret is the user's to type on the phone, never the
  build's, and never part of an address. The relay does not count minutes yet: that comes with the first app that
  needs it.
- **One secret, for every call.** A relay that has a secret asks its three calls for it too (Jarek, 2026-11-24): a
  secret that only guarded the live line left the calls open to anyone with the address. The caller says it in the
  body, as the greeting of a live line does, because a header takes no sign outside Latin-1 and a body takes any
  secret a greeting can; the relay forwards only the fields it lists, so the secret stays there. It is looked at
  before the model, so a stranger learns nothing of which models the relay allows. Which of the three calls it
  forwards a stranger can tell: a call that is not forwarded (v0.0.51, the calls a developer names) is answered
  404 before anything of it is read, the secret included, and one that is forwarded is answered 401. And `openRouter` refuses to carry a
  secret to a relay not named with `https` (plain only on this device), calls the address that was checked, follows
  it nowhere else, and gives its failures no `cause`, since whatever failed may hold the body that was sent.
  `fluxLive` and `openRouter` check a relay's address with one function (`src/relayAddress.ts`). A relay with no
  secret answers as before.
- **No key travels in the clear.** An upstream is named with `https`, or `wss` for live speech, unless it is on the
  same machine. The relay follows an upstream to no other address, for the three calls as for live speech, so a
  redirect gets no key and no recording.
- **What the relay starts ends with the caller.** When the caller leaves, the relay tells the host to stop reaching
  for the upstream, and closes it if it opened all the same. A host that is closing says so (`Sockets.closing`); the
  relay then tells each caller it is going (1001) and lets go of the upstream at once, without waiting for the
  caller to answer. The Node server does this when it is closed, and drops an upstream outright, open or not, so no
  goodbye waits behind queued sound. Set listening again, it takes live callers again.
- **The Node server takes only its own WebSocket path, and none without live speech.** An upgrade on any other path
  is left to the app's own listener, when it has one; with no live speech set the server listens for no upgrade at
  all. The upstream of the three calls is used spelled as the developer spelled it, a query of its own
  included, as it always was. It is always a whole address, written with its scheme and two slashes, and with
  `https` (`wss` for live speech), or plain `http` (`ws`) on the same machine (`localhost`, `[::1]`, anything in 127, also as IPv6 writes it: `[::ffff:127.0.0.1]`; no other spelling)
  and no other scheme, so the address that was checked is the one that is used on either host. A host that brings
  its own `fetch` names a whole address too. For some rounds of review it could name a path on itself, as it could
  before this change; every way of checking such a name left one that came to mean another host, so it was removed
  (Jarek, 2026-11-23). The live upstream is dialled at the address that was checked.
- **An upstream that misbehaves is dropped at once.** When the Node server's socket to the upstream fails (a
  message too large, say), it is destroyed there and then, so the caller hears 4502 as soon as a Worker's would.
- **A refused upgrade leaves no socket behind.** The Node server destroys the socket once its answer is written,
  also when the caller keeps its own side open.
- **A caller who will not say goodbye is let go of.** When the relay closes a line, the Node server waits one second
  for the caller's answer and then drops the socket; unanswered, `ws` would hold it for thirty.
- **A host hands the relay its sockets when it makes it**, so what `relay` gives back still takes one request and
  fits wherever it fitted before.
- **Neither host chooses a subprotocol.** A Worker's answer names none, so the Node server names none either,
  where `ws` would have named the first one a caller offered. A caller that insists on one is turned away by both.
- **It holds little.** A message of the upstream's over 64 kilobytes, text or sound, ends the line (4502) on both
  hosts. On Node the
  relay stops passing to a side that has stopped taking once a mebibyte is queued for it (1013). A Worker's
  WebSocket does not say how much it has queued, so there the runtime's memory limit is the bound.
- **The upstream is Cloudflare's AI Gateway, for both hosts.** Reaching Workers AI through a Worker's own binding
  would have made the Worker a different server from the Node one. Tried on 2026-11-23: a WebSocket to the
  gateway's Workers AI path opens with the header `cf-aig-authorization`, and Flux answers as it does directly.
- **Each host takes and opens a WebSocket in its own way** (as Jarek agreed on 2026-11-23), because no web
  standard covers either: a Worker takes one with `WebSocketPair` and opens one with its own headers through
  `fetch`; Node does both with the `ws` package. Each is a few lines beside `relay`, and every case of the live path
  runs against both hosts for real, the Worker in Cloudflare's own runtime on the test machine. The tool that runs it
  is installed apart, from `workerd/package.json`: npm installs every tool in the root `package.json` to build
  Earshot for an app that takes it from Git, and this one runs on fewer machines than the rest (a test holds that).
- **A relay can be for live speech alone.** With no upstream for the three calls it forwards none of them. A
  host that is handed an upstream for the three calls but no key for it does not start: the example Worker's
  `wrangler.toml` sets `UPSTREAM`, so a Worker for live speech alone takes that line out.
- What those runs and the gateway showed, which the docs did not say:
  - The gateway does not answer with a subprotocol when the token is sent as one, the way its docs give for
    browsers. Node's WebSocket then fails the connection; a Worker's does not. So the token goes in a header.
  - A Worker gives a WebSocket's sound as a Blob unless asked for an ArrayBuffer, and takes a message of more than a
    mebibyte, so the limit on a piece of sound is the relay's own.
  - A Worker's `fetch` follows a redirect, headers and all, unless told not to.
  - A Worker's `fetch` refuses `redirect: 'error'` outright, before it calls anything. So the relay asks for the
    redirect itself (`manual`), on both hosts, and answers 502 to one. Versions 0.0.36 to 0.0.40 asked for `error`:
    on a Worker each of the three calls was answered 502 without the upstream being called. The tests ran the
    Worker's three calls as a function in Node, where `error` is allowed; they run in Cloudflare's runtime now.
  - Node's own WebSocket can send a header, but it asks a second time when answered 401, and it cannot drop a
    connection it is still making. So the Node server opens the upstream with `ws`.
  - `ws` hands on a message that came with the opening before a promise made at the opening is read. So a host hands
    the relay the line at the moment it opens, and the relay listens at once.
  - Workers AI takes every setting of a speech model as text, a number or a boolean being refused.
- The app lists the relay twice in its whitelist: `https://` for a hold and `wss://` for live speech. The store
  check cannot see a missing `wss://` entry, because the address is made from the host as the app runs.
- A shipped build of the example takes every host from its build (`EARSHOT_RELAY`); only a trace build, as the
  simulator tests make, takes its log relay from the page's `logs` flag. It offers to share its log only when built
  with `EARSHOT_RELAY_KEEPS_LOGS=1`: a relay set up for voice alone answers every batch with 404. It then says, in
  its network permission and beside its switch only, how long the relay keeps a log: `EARSHOT_RELAY_LOG_DAYS` (30
  unless set), as the relay reads it, and one day more.
- The example takes the relay's secret from a field on its phone page only, and says it with its three calls as with live speech. It reads the field at each call and makes a new caller only when the secret differs, so what a caller knows of a refusal (the thirty seconds it holds back) outlasts an edit that changed nothing. What the glasses show is written to the
  console only in the build the simulator tests make, never in the packed one: with live speech a frame holds what
  was said.
- Not tried yet: a deployed Worker, and live speech from inside the Even app.

## Alerts (slice 7, built)

An app on the glasses is a web page that runs only while it is open in front. Even's SDK (0.0.16) gives it no way to
post a notification or to come to the front, so a server that wants the wearer's attention while another app is in
front has no way through it. The glasses do show the phone's notifications whatever is in front. So an alert goes to
the phone: a server sends it to a hosted service, the service pushes it to Earshot, a web app on the wearer's phone,
and the phone shows it as any app's notification. Tried on 2026-11-30 on an iPhone: a Home Screen web app's
notification reaches the lens over a Hub app, once the Even app has listed the web app (it does after the web app's
first notification) and allowed it.

- **Every app that adopts Earshot gets it at once.** The other way considered, a card drawn by whichever Earshot app
  is in front, pays off only once one wearer runs several Earshot apps.
- **Pairing is a code.** The glasses app asks the service for a pairing and shows its code; the wearer types it into
  the phone app. The pairing's `id` is what the app's server sends alerts to, with the server key the service gave
  the app, and it is all the app is told (`changed`); the pairing's `secret` stays with the screen and the app's
  store, to ask after the pairing, test it and remove it. Two unlike apps use it alike: one that watches a price and
  one that runs a long job each open the screen once, hand the `id` to their server, and their server alerts when
  its own work says so. What an alert says, and when, is the app's: Earshot only pairs.
- **The phone is where a pairing is seen and ended.** The phone app lists every app it is paired with, and the
  wearer can remove any of them there. A phone has one pairing of each app: typing a new code of an app it is
  paired with replaces the old pairing, at the service, in the same step. So a pairing the glasses lost track of,
  through a failure they could not see the end of, is never hidden and never stays: the wearer sees it, and pairing
  again ends it. The glasses do not keep a list of such pairings to settle later; that was built and taken out
  (review of the slice, round 5), because each way of settling them raced with the screen. A service an app brings in place of the
  hosted one must give the wearer the same: a list to see and end pairings, and one pairing of an app for each
  phone. So the glasses unpair nothing on their own: only the wearer's Unpair removes a pairing. Every rule that had
  the glasses unpair a pairing they judged stale could be raced into unpairing the live one (rounds 6 and 7).
- **Setting up the phone is Earshot's, not each app's.** A wearer who has never used the phone app is told where to
  get it on the screen that shows the code, under the code: the service names its phone app's address with a code
  (`phoneAppAt`, its `https` URL), and the phone app walks the rest, from the Home Screen to the Even app's
  notification list. So an app adds the alerts screen and writes no setup steps of its own. The address comes from the
  service, not from the app's build, so a new address for the phone app reaches every app without one rebuilding, as long as the service still answers at the address each app was built with and gives the new phone app address there, and the app is on 0.0.68 or later: an older one does not read the address at all. The
  way considered to have no code at all, pairing by the Even user's id or the glasses' serial number that every app
  can read, is not taken: neither proves who asks, so anyone who knew a wearer's id could pair their own phone with it
  and receive that wearer's alerts.
- **The address is shown whole, on a row of its own, as the browser opens it.** The screen checks it (`shownAddress`),
  whatever transport gave it, and shows it with its `https://` on its own line after the words that lead to it
  (`noPhoneApp`), so the browser opens it over `https` whatever it does with an address typed without one. It takes
  only `https://`, a host of letters, digits and `-` with a dot in it and no port but `https`'s own, `:443`, which it leaves out, and a path of those and `.`,
  `_`, `~` and `/`, that the browser keeps as written: no `%`, no `..`, no query, fragment, name or password. So the
  lens draws every letter as it is (it draws a backtick as an apostrophe, which turns a host into another), and
  `/phone` and `/phone/` stay two pages. No other port, since a browser opens some ports not at all (`:25`). After `https://` it is at
  most 32 characters, which fits one row of the 576-pixel lens in its widest letter, 16 pixels, after the 61 that
  `https://` takes: so the lens never breaks it at a hyphen, and a notice hides it whole or not at all, never leaving
  a part that reads as another address. Since a page of a text holds only whole rows within its bytes, the app's own
  words, however long, cannot cut it either: they push it to the next page. An address the screen does not take is not
  shown, and the code still is. `earshotCloud` refuses a code with such an address (E14), so a custom transport shows
  the code without it where the hosted one shows the service's failure instead; Earshot Cloud refuses such an address
  at start, so it never sends one. A code with no address is still a code: the screen shows the first two lines only,
  as before. The hosted service's address was made short enough by naming its Worker `earshot`; the Worker at the old
  address runs the same service on the same database, so an app built with the old address is answered with the new
  phone app address. The move removes every pairing first (the service repository's README says how), so an app
  that kept one finds it gone at the next opening: `changed` hears `null` and the screen shows a new code, with the
  new address.
- **The transport is `Alerts`**, five calls an app can replace (E2): `pair`, `state`, `drop`, `test` and `unpair`,
  with the name of its service, the name of the phone app its codes are typed into, and how often a code may be
  checked (`checkMs`, three seconds unless it says). The service name is a namespace: the screen hands a pairing kept
  under it to any transport of that name, so two transports share one only when each may use the other's pairings.
  The code on show names the phone app of the service that gave it, whichever screen shows it. A code may come with
  the form to show it in (`display`), and with where to get the phone app (`phoneAppAt`). `drop` removes a pairing only while no phone has typed its code, in one step at the service, so a
  code left behind can never take a pairing the phone just made with it. `earshotCloud` (`src/cloud`, the third
  folder that may open a connection) is the hosted service's; `scriptedAlerts` stands in for it in tests and demos
  (E4), as a service of its own each time, answering only for pairings it gave. The app names the service's address
  and its own public id, which `earshotCloud` checks is one; Earshot holds neither. The secret travels in a header,
  and only to a service named with `https`, plain only on the same device, with the address check the relay's
  transports use; plain on the same device stays there only if nothing between, such as a proxy the environment
  sets, carries it elsewhere, as for the relay. A redirect is followed nowhere and no answer is taken from the
  browser's cache. No cookie of the page and no `Referer` is sent: the bearer is all the service needs. A browser
  still sends the page's `Origin` to a service on another origin, as it must for any such request.
- **What the service answers is read in full or not at all (E14).** A state it does not name, a code that is not
  eight digits, an id that is not letters, digits, `_` and `-`, a secret no header can carry, a time that never
  comes, a phone app address the alerts screen would not show, or an unpair not answered `removed`, is no answer. A pairing that could not have come from the service, as
  one read back from a store, is sent nowhere, and its state is `gone`. A request that cannot be made fails with the
  transport's own words, and carries nothing of the failure, which may hold the secret. An answer the screen could
  not read leaves what happened at the service unknown, so the screen acts on none: it removes nothing and tells the
  app nothing, and a test whose answer it could not read says the outcome is unknown, never that it reached no phone.
- **The screen** (`alertsScreen`) keeps the pairing in the app's store, under the app's key and the service's name
  written apart, so a pairing and its secret never reach another service, and tells the app (`changed`) when it
  pairs and when it is gone. Its states:

  | State   | Shows                                  | Goes on to                                        |
  | ------- | -------------------------------------- | ------------------------------------------------- |
  | asking  | Getting a code…                        | waiting with the code, or failed                  |
  | waiting | Open Earshot on your phone and type it | paired, or expired when the code's time has come  |
  | paired  | Alerts from this app reach your phone  | asking, after Unpair or when the phone removed it |
  | expired | The code ran out                       | asking, on New code                               |
  | failed  | The alerts service did not answer      | asking, on New code                               |

  A screen with a kept pairing opens on paired and asks the service once whether the pairing is still there; only
  when it says so, and only if nothing was saved or removed meanwhile and the store still holds it, is the app told
  the id again. A store that cannot be read then ends the check: it is not taken for a pairing that moved. A check that fails while waiting is let go: the next one may reach
  the service. A code runs out at the very time the service gave, whether or not the service answers. Every input
  is an action in Even's menu (E3, E9); New code is blocked while a code is good, Send a test alert and Unpair while
  nothing is paired, and Unpair asks first (E21).

- **One state for each store and key.** Every alerts screen on the same store, key and service, a screen opened
  over itself or a new one made at each opening, shows one state, with one code and one set of checks. Its work
  starts with the first showing and ends with the last (E7). The app is told through the topmost open screen that
  has a `changed`, chosen when it is told; with screens open and none of them with a `changed`, nobody is told, and
  with none open, the last that closed with one in the same opening (a run of showings with no gap), never one from
  an opening that has ended. So a showing under another shows what happened over it when it
  comes back. Asking for a code, waiting for it and checking a kept pairing each end when the next begins. Writes
  to the store take turns. A pairing found late (a code left behind or run out, which the phone typed in time) is
  saved and shown at once, and a newer code nobody typed is dropped, but only when nothing was saved or removed
  since its code was asked for; otherwise it is left to the phone. A removal removes only the pairing it was for. The app is told one change at a time, in order, and the screen waits for what `changed`
  returns before the next; what it throws or rejects with is the app's, and changes nothing of the pairing.
- **Unpair and the test are for the pairing on show.** Each is offered under a name of that pairing alone, its id and
  secret together, numbered when it comes on show and shared by every screen on the store and key, so a choice made
  for one, by touch or by voice, runs on no other (E5). A second Unpair waits for the first, and an unpair that finishes after
  the screen was left and opened again still brings it to a new code. One the service refused says only the screen's
  own words, and nothing once the screen is gone.
- **What the screen starts ends with it (E7).** Leaving it stops the checks and drops the code: a phone that typed it
  keeps its pairing, and a code nobody typed cannot pair a phone after the wearer has gone. A code the service gives
  only after the screen was left is dropped too; asking for one is not cut short, so its answer comes and can be
  dropped. When the service cannot be reached, the code runs out there in ten minutes.
- **The code is on the glasses**, so `trace` writes it to the console with each frame, as it writes what live speech
  heard: a trace writes all the glasses show, which is what the simulator tests read the code from. So it is for a
  build for tests only, as the README says (Jarek, 2026-12-01).
- **A test is fixed words.** The service pushes "Alerts from this app reach your phone." under the app's name, three
  a minute, so a glasses app with no server can check the way, and the test can say nothing else.
- Not tried yet: the Even app's web view reaching the service (the service answers any page's first check, as the
  relay does), and the screen on real glasses.

## Wake word (built with the first app that uses it, E8)

A second way to start a voice command, hands-free: a spoken phrase in place of a hold. Hold and the phrase are two
triggers of one path. After either, Earshot shows the overlay, records, transcribes and sends the words down the
stack. A hold ends at release; after the phrase, a pause in speech or a longest length ends it.

- It is one more listener (above). While it is on and the app is open on the glasses, the detector listens through
  `glasses.listen`, on the phone. Nothing leaves the phone until the phrase is heard.
- The detector is the app's: it takes the audio and says when it heard the phrase. The app picks the engine and sets
  its own phrase. Earshot ships no detector and no model, because the open models found so far have licences that do
  not clearly allow commercial apps.
- Sound marked as someone else's voice is not handed to the detector.
- It is off until the app turns it on, so an app can make it the user's choice.
- A hold works as always while it is on: it has the microphone to itself, so the detector does not hear the command.
- The command after the phrase is recorded by the shell the way a hold is, with the microphone to itself.
- The phrase cannot open the app: an app runs only while it is open on the glasses.
- An action that asks first is still answered by a tap.

## Log (slice 8, built with the first app that uses it, E8)

When something goes wrong on the glasses, the wearer can rarely say what. An app needs a record of what happened
around it: what the glasses were asked to draw and how long they took, which inputs came and when, what a hold heard
and what the navigator made of it, and what the app's own work did. Most of that passes through Earshot, which owns
input, draws, the hold, the relay's transports and the store, so Earshot keeps it, and the app adds its own events to
the same timeline. Nothing in it is content: no words, no labels, no targets, no text on the glasses.

Two unlike apps use it alike. A chat app logs its sync with its server as `sync.pull` and `sync.push`; a wearer
says replies vanish, and the log shows each send failed with a status while the glasses drew on time. An app that
drives a long job on a server logs each poll's outcome as it changes; a wearer says the glasses froze, and the log
shows `glasses.hang` on a rebuild with the phone's network fine. Neither writes a line of logging for the glasses or
the voice: Earshot's events are there already.

### The event

One line of JSON for each event:

```ts
{ t: 1764658800000, s: 'k3f9', n: 412, k: 'glasses.slow', l: 'warn', d: { input: 'tap', ms: 1840, drawMs: 1610 } }
```

- `t` the phone's time, `s` the session (64 random bits in hex, new at each launch, so no two launches share one), `n` its number in the session, `k` the kind,
  `l` its level, `d` its fields. `s:n` names an event: copies of a log are merged by it.
- **A kind's fields are a schema, checked when the kind is made and again for each event.** A field is
  `'number'`, `'boolean'`, `'text'`, a list of words (`['ok', 'failed']`), `{ each: … }` for a list, or fields of
  its own, three deep at most; a field whose name ends in `?` may be left out. There is no field for any object and
  no map, since a map's keys, like a dictionary's, could be anything. The TypeScript type of an event comes from the
  schema, so the schema is the one place a field is declared. When an event is logged each value is checked against
  its field: a number that is not finite, a word not on its list, a value of the wrong kind or a field the schema does
  not name is left out, so an object that holds more, however it was typed, gives nothing more. `text` takes
  `Scrubbed`, what `scrub(text, max)` and `errorFields(error)` return, and is scrubbed again as it is logged. `scrub`
  cuts any run of sixteen or more letters, digits and symbols, as a token or an id is, and every character outside a
  short plain set; `errorFields` gives an error's name and its message without addresses, quoted text or what follows
  a quote, but keeps its other words, so it is for errors whose names and messages the app knows. It reads what it
  can and never throws: a name or message that throws or is no text is left out, so logging in a catch never hides
  the error being handled. Earshot's own
  events give an error's name only when it is one of a fixed list (`failureOf`), `other` otherwise, since a name can
  be any text, and its status. An event that lacks a field its schema requires, as after a check left a value out, is left out and `log.unfit` names its kind; an event over 4,000 characters is left out, and `log.large` names its kind: one that
  large would fill a segment and could not be sent.
- **A kind is made only by `kind()`**, which checks its schema: one written out by hand does not compile. A kind's
  name is `group.name` in letters, digits, `_` and `-`, at most 64 long, as the relay takes it; another is refused
  when the log is made. The log keeps its own frozen copy of each event, from this launch or an earlier one.
- **A kind is declared once, with its level.** Its group is the word before its first dot.

  ```ts
  const kinds = {
    'sync.pull': kind({
      level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
      fields: { ms: 'number', outcome: ['ok', 'failed'], ...failureFields },
    }),
    'sync.tick': kind({ level: 'info', detail: true, fields: { waiting: 'number' } }),
  }
  const log = createLog({ version, storage: bridge, preset: TEST_BUILD ? 'test' : 'production', kinds })
  const glasses = new Glasses(life, bridge, { log })
  log.add('sync.pull', { ms: 240, outcome: 'ok' })
  ```

  The level is `info`, `warn` or `error`, fixed by the kind or worked out from its fields; a call never picks its own,
  so whether an event is a problem is decided in one place. A level is for reading (`earshot-logs --level warn`),
  never for deciding what is kept. A kind marked `detail`, by itself or by its fields, is kept only where its group is
  at `detail`; elsewhere it is counted, and `log.counts` gives the counts every ten minutes, each kind by its whole
  name, in as many events as their size takes; `log.dropped`, `log.large` and `log.unfit` name a kind whole too. An app's kinds cannot
  start with Earshot's groups (`app.`, `net.`, `glasses.`, `voice.`, `log.`), by the types and when the log is made.

- The app hands the log to its `Glasses`, and the shell over them finds it there: Earshot's events and the app's
  go into one log.

- Earshot's own events carry counts, positions, outcomes, statuses and times. Never a target's id, `say` or `value`,
  a label, words heard, or text on the glasses (E6).

### Presets

The app names its preset from its own build, as a Rails app names its environment: Earshot cannot tell a test build
from an installed one. With none named, it is `production`.

|                          | `test`             | `development`          | `production`                                    |
| ------------------------ | ------------------ | ---------------------- | ----------------------------------------------- |
| Earshot's events         | all, uncapped      | all, uncapped          | all, capped                                     |
| Each input and each draw | every one          | every one              | the slow and the failed, and counts each 10 min |
| Kept in                  | memory             | the Even app's storage | the Even app's storage                          |
| Written to the console   | each event, tagged | no                     | no                                              |
| Shared                   | never              | when the user opts in  | when the user opts in                           |

The trace (`Glasses` option `trace`) is apart from the log: it writes the glasses' text and what live speech heard
to the console, for test builds, and is never kept. No preset and no setting puts content in the log. The promise is
the log's, not the console's: the shell still writes to the console an error an app's action or agent throws, as it
was thrown, as it did before the log, and the console is the web view's own, never kept or sent by Earshot.

The settings an app may change, beside the preset's: each group at `detail`, `summary` or `off` (`log` cannot be
off), how many events and how many days are kept. Sharing sends every three minutes, which is not a setting. Only these, until an app needs
another (E8).

### What Earshot logs

| Group      | Events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.`     | `boot` (version, preset), `foreground` and `background` (by the glasses or the page), `exit`, `stall` (the phone's JavaScript held up two seconds or more, in front), `unclean` (the last session ended with no exit or background, with about how many minutes ago it was last alive, and nothing of its events, which a forget may cover), `error` (an error nothing caught: thrown or a promise refused; its name from the fixed list, and the file, line and column it was thrown at; never its message), `action` (each action the wearer ran, below)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `net.`     | `online`, `offline`, `change`: the phone's network and its type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `glasses.` | `input` (its kind and a menu item's number; detail), `unread` (an event Earshot could not read, which ran nothing, E14), `burst` (three or more inputs within 50 ms), `draw` (each call: op, boxes, ms, whether the glasses took it and what they answered by kind, and for a new page whether it is the first and how many boxes came, went or moved, whether the menu or the pictures changed, never their names; a quick text update is detail), `retry` (the wait before the next try), `hang` (a call with no answer in five seconds), `behind` (a frame drawn a second or more after the first draw it replaced was asked for, and how many it replaced), `slow` (an input over 1.5 seconds from the frame asked for within a tenth of a second of it, so while it was handled: to ask for it, waiting behind another, drawing; slow and failed draws have a cap of their own), `draws` (how many, failed, the mean and slowest time, every ten minutes) |
| `voice.`   | `hold` (recorded, short, silent, left, called off, no microphone, no voice set up; seconds), `stt` (heard, empty, failed; seconds, ms, status), `nav` (answered or failed; how many options, ms, status), `verdict` (what the agent that took the words made of them: sure, unsure, handled, none, not mine, and which agent), `slow` (given up on after its time), `failed` (a command that failed before an action ran: an agent that threw on the words; an action that fails is `app.action`)                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `log.`     | `kept` (the events found from earlier launches), `counts`, `dropped` (past a cap, of which kind and how many; never the key, which may be a target's), `slow` (a write of the log over a second), `unkept` (a write no place took, and when one takes it again), `share` (on, off, failing, refused)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

A screen is not named in `glasses.` events: its id is the app's, and may be a target's. They give `depth`, how deep
the screen that asked for the frame is on the path, taken when the frame is asked for. A numeric answer of the bridge
is kept as `code`; any other answer by its kind alone, and a throw as `threw`, never what was thrown.

### What an app gets without a line of its own

An app that writes no logging code still has a log worth reading: the log is made for it, it says what crashed and
what the wearer did, and an app that shares gives the wearer Earshot's own switch.

- **A log by default.** `Glasses` makes one when the app passes none: on the bridge itself as its storage (so it
  takes its turn with any other log on that bridge, One log on a storage at a time below), in memory when the bridge
  has no storage calls or another log in use holds it, with the version `unknown` and the preset `production`, and ends it with itself. It adds no
  API: an app that wants its log, its version, its preset, its own kinds or sharing makes its own and passes it, and
  one that wants nothing written passes its own made with `storage: null`, which keeps it in memory only. Its cost
  is any log's: up to about 1.9 MB of the Even app's storage under Earshot's keys.
- **Errors nothing caught.** The log listens on the page for `error` and `unhandledrejection` and logs `app.error`:
  `from` (`thrown` or `refused`), the error's name when it is on the fixed list (`failureOf`), its status, and
  `at`, the script, line and column it came from: from the event, or else from the first frame of the stack, read
  only as a frame (`    at …(file:line:col)` or `name@file:line:col`) after the error's own first line, so a
  message that looks like a frame is never taken for one. Only a script's file name (`.js`, `.mjs`, `.cjs`, `.jsx`,
  `.ts`, `.tsx`, `.html`), without its folder, query or fragment; anything else gives no `at`. Never the message or
  the stack itself, which may hold what the wearer said or saw. In `production` at most ten in a minute; past that,
  `log.dropped`. The page still reports them as it does.
- **Every action the wearer ran.** The shell logs `app.action` once an action it started is over: `via` (`touch` or
  `voice`), `risk`, `asked` (whether the wearer was asked to confirm first), `outcome` (`done`, `failed`, `blocked`,
  `gone`, `unknown`, `changed`, `left`), `ms` from the run to its end, for `failed` the error's name and status
  (`failureOf`), and `id` only for an action the app named. Never a target's id or anything of the target.
- **Action names, as a route table.** An action's id is the app's, and may be made from data: one action for each
  saved place, with the place's id, which may be private (E6). Earshot cannot tell a name from data, as a web log
  cannot tell `/places/home` from its route, so it does what web logs do with routes: the app declares its names,
  `createLog({ actions: ['open', 'delete'] })`, and `id` is logged only for an action whose id is on that list, and for
  Earshot's own, known by how Earshot made them, not by their ids (`back`, `home`, `earshot.share`, `earshot.up`,
  `earshot.down`, `earshot.choose`). Any other action is logged without it, an app's action that takes one of those
  ids too. The shell decides before it hands the event to the log, so a log of the app's own never sees an id it was
  not to keep, and the log's field takes only those names as words, never scrubbed.
- **Outcomes.** The outcome says how the action itself ended: `left` is one whose screen the wearer moved off
  before it ran, so it never ran, or whose work its screen's lifetime ended (`LifetimeEnded` once its screen has
  gone, or its screen's own lifetime has ended); `cancelled` is one whose work another lifetime of the app's ended while its screen stayed; one that ran to its end is `done`, whatever moved while it ran. Who moved the screen while an action waited
  (the wearer, another action, or the action after an `await`) cannot be told apart without the app's help; the
  inputs and draws around it show what the wearer did and saw. Earshot's own moves (Go back, Go home and the
  moves on a screen) are detail when done; every other action is kept. Opening More or a pick list is a screen, not an action: the action picked there is the one logged.
- **A switch to share, made by Earshot.** `log.shareAction(words?)` is an action the app lists with its others
  (E3, E9): `earshot.share`, risk `confirm` (E21), saying "Share logs" while off and "Stop sharing logs" while on,
  each asked first. It turns sharing on or off; blocked, it says "This app shares no logs" when the log has no
  `share` (or is `test`). The label is read again when the wearer taps yes, so a choice that changed while it asked
  is refused, as for any action, never turned the other way. The two labels are Earshot's own, so they always read
  apart; the app changes only the blocked words (`{ none }`), since no app has needed its own labels or hint (E8).
- **The choice is kept, by simple rules.** The wearer's last word is kept under `earshot.log.sharing`, `on` or `off`,
  so neither old `off` nor new `on` can be undone by a write that was lost:
  - Turning off writes `off` before its forget, and only when there is something to forget, so an app that restores
    "off" for a wearer who never shared writes nothing, and the first turning on still sends what came before.
  - Turning on writes `on` only once its first round has saved the share state and is still on, and again at the
    next round if that write was refused, so `on` is never kept while a forget it replaced is not saved.
  - A launch that reads `off`, `on` with no install id kept (an `off` whose own write was lost), nothing while the
    share state keeps a forget and no install id (an `off` whose write was lost before any choice was kept),
    anything but `on`, or cannot read the choice, starts clean the first time
    it knows its share state (at load, on a read tried again, or in a round), whatever the app called first: it
    drops the install id and every destination's number, keeps a forget that lets no launch through (its session is
    `0000000000000000`, which no launch has), and saves it. A launch is added to the list of launches a forget lets through only when it turns sharing on, or
    loads while the choice is `on` and the share state keeps an install id: so a turning off whose own write of
    `off` was lost, but whose forget was saved, still lets no later launch through. So turning on again shares the launch that turns it on, from its start (also what it
    logged before the turning on; in the launch that turned sharing off, only what came after that turning off), never what other launches logged while sharing was off, and never what came
    before a turning off whose forget was lost.
  - A launch that reads `on`, with an install id kept, turns sharing on once the log has loaded, as `sharing(true)`
    would, unless the app called `sharing` first. A share state read late turns it on then.
  - So sharing comes back on only when the turning off saved neither its choice nor its forget, and storage then
    takes no writes at all. An app that keeps the choice itself calls `sharing` before the log has loaded; a call
    after it still turns sharing off at once, but a round restored to on may have sent a batch by then.

A note app and a timer: the note app makes its log with `actions: ['open', 'delete']` and a relay, and lists
`log.shareAction()` in its menu; a wearer says a note would not open, and the log shows `app.action` `open` `failed`
with `TypeError`, and an `app.error` the note's renderer threw later, outside the action, at `main.js:812:14`. The timer passes no log at all: the one `Glasses` makes keeps its errors and its
actions, unnamed, for the next launch's `app.unclean` and for a debugging build.

### How much

- `log.capped(key, { max, windowMs }, kind, d)` logs at most `max` events of one key in a window, and then one
  `log.dropped` with how many it left out.
- `log.changed(key, kind, d)` logs only when `d` differs from the last one logged for the key: a state, a count, a
  failure that repeats. A first value is logged, each change after it, and nothing while it holds. It remembers
  the last value of a thousand keys at most, the oldest let go first, and only a value it logged, so a key it let go
  of, or a value too large to log, is said again.
- The log keeps 8,000 events or 3 days, whichever ends first, in memory. Its storage holds about 240 characters an
  event on average (about 1.9 MB for 8,000), so a launch after one with wider events finds fewer. Idle, an app logs a few events an hour,
  and an hour on the glasses about a thousand, so three days of two hours each fit. More detail keeps fewer days, and
  a problem a wearer reports often began the day before: that is why `production` logs the slow and the failed, not
  every input.

### Where it is kept

The log is kept in the Even app's storage, and only there: `createLog` takes the bridge's storage calls
(`EvenStorage`, Storage above), not the app's store, whose places may be the app's own server, so the log leaves the
phone only when the wearer shares it. Not the web view's either, which may be empty at each launch. With
`storage: null` it is kept in memory alone.

- **In segments.** The events go into a ring of keys, `earshot.log.0` to `earshot.log.N`, each up to 64,000
  characters (a first guess); only the open one is written again. A launch goes on in the slot written last. When the open segment fills, or the
  launch's last slot is full or past the ring it may use, or no slot could be read, the log goes on in the oldest slot
  of that ring: an empty one first, never over a slot it could not read while another is left. A boot reads them all and merges them by `s:n`, and writes back each segment with every event checked again
  against the kinds the app has now: a line that is not an event, an event of a kind the app no longer has, a field
  the kind no longer lists and an event older than `maxDays` leave the storage, not only the log. A segment that
  cannot be read is left out.
- **Never in a draw's way.** The Even app answers one call at a time, and a write of the log goes through it as a
  draw does. Every read and write the log and its sharing make of the Even app's storage waits, at the place itself,
  until no call to the glasses waits; a call that starts in the same moment can still overlap one, as the two take
  turns at the Even app and not in Earshot. So the open segment is written only while no call to the glasses is waiting (a draw, a microphone open or
  close, a shutdown): when it has changed, at
  most every five seconds, and at once when the app goes to the background, after the draw on its way. When the page
  is going away (`pagehide`) it is written at once, draw or not (a call already waiting for quiet starts then too, and a log still loading writes as soon as it has loaded), also while the log is ending; only a share state already
  on its way goes first, since a launch's join is saved before its segments, so the events it writes stay shareable; it goes ahead of a share state tried again then, which starts once every segment write of that moment has reached the storage: there is no later, and a draw for a page that is
  leaving no longer matters. `log.end` waits for the glasses to be quiet and then writes, and ends once no batch it sent still waits for an answer (it does not wait for one to write); as the page goes, a refused write is tried again at once; if the storage
  refuses two of its writes (the size of the ring among them), it gives up; a write that went through counts toward
  nothing, and nothing that happens in between (the glasses going quiet, the network, the page going) adds a try. Each write takes the open segment first; an
  ordinary write takes at most two other slots, while one at the end or as the page goes takes them all. The next
  write starts only once every part of the last has settled, also when one part was refused. A log the app gives to more than one `Glasses` waits until each of their bridges is quiet, also for a call an ended `Glasses` still makes (closing its microphone); a bridge lets a log go once the log has ended. `app.unclean` looks at the session the alive key
  names (or, when that key cannot be read, the session of the newest line stored), and at the latest lifecycle event of it the storage holds that its schema takes, not only those kept in memory: also one older than
  `maxDays`, and one in the slots a smaller ring has not cleared yet; a launch is numbered past every order it reads, of a kind it still has or not, those
  slots included, and a line whose order is no number counts as order 0.
- **The ring's size is kept** under `earshot.log.ring`, and `createLog` refuses a `maxEvents` that is not a whole number from 1, a `maxDays` that is not above 0, and a `maxEvents` whose ring would need more
  than the 10,000 slots a kept size can name, so a launch with a smaller ring clears the segments it no
  longer uses. The smaller size is written only once those segments are cleared, so a clear the store refused is
  tried again by the next launch. A launch with a larger ring writes no slot past the size kept (two when none is kept) until it has
  recorded its own, so no slot it fills lies past what a launch after it reads as the ring. A launch that could not read the size writes only within the slots it found in
  use (two at least, or up to the last slot it read holding data) and records no size, so it never writes past a ring it does
  not know. A size that is not a whole
  number from 1 to 10,000 is never written over: which slots it named is not known, so every launch after takes earlier launches as possible.
- **Alive.** A small key, `earshot.log.alive`, holds the session and the time, written with each write and every
  thirty seconds while the glasses are quiet, so a boot after a crash or a kill logs `app.unclean` with when the last
  session was last alive.
- A crash loses what was logged since the last write: five seconds at most while the glasses were idle.

### A report

`log.bundle()` waits for the earlier launches to load and gives the whole log as JSON lines, after one line of `log.report` with the version and the preset. It
takes nothing of the app's: what a report should say of the app, the app logs as an event of its own first, through
its schema. Where a report goes is the app's: a thread on the user's own
server, a mail, its own service. Earshot sends no report.

### Sharing with the developer

Off until the wearer turns it on, in the app. A log that may share is given its one transport when it is made,
`createLog({ ..., share: relayLogs({ host, secret? }) })`, and never another; `secret` may be a function, read at
each send, for a secret the wearer types after the log is made. The switch is the app's to draw: an
action on the glasses (E3, E9), a setting on the phone. Both call `log.sharing(on)`; `log.shareStatus` says
`{ on, sentAt, problem }` at any moment, and `log.onShareChange(listen)` says when it changed.

**States.**

| State      | Sends                                                           | Left by                                                                                                                        |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| none       | never: no `share` given, or `test`                              | nothing: every call is a no-op and `on` stays false; without `share` a launch still joins a forget while sharing is on (below) |
| off        | nothing                                                         | `sharing(true)` to on; `sharing(false)` to forgetting, when there is something to forget                                       |
| on         | now, then every three minutes and when the phone is back online | `sharing(false)` to forgetting; `end` to ended                                                                                 |
| forgetting | nothing                                                         | the forget saved, to off; not saved, to owed                                                                                   |
| owed       | nothing, until the forget is saved                              | `sharing(true)` to on, whose rounds save the forget before anything else; `sharing(false)` to forgetting again                 |
| ended      | never again                                                     | nothing: every call after `end` is a no-op                                                                                     |

**Transitions.**

- `sharing(true)` from off or owed turns it on, logs `log.share` `on` and resolves at once. From on it does nothing.
- `sharing(false)` from on stops at once: its timers end and a batch on its way is aborted. It logs `log.share`
  `off`, then forgets: it drops the install id and every destination's number, keeps the allowlist below with this
  launch's sequence at the call as its cutoff, and saves that. It resolves once it is saved, and rejects if it could
  not be, the forget staying owed. From off it does the same, unless there is nothing to forget: no install id is
  kept and nothing is owed, so an app that restores its "off" at every launch forgets nothing each time.
- The calls take effect one at a time, in the order they were made: one made while a forget is being saved waits for
  it. A `sharing(false)` that waits still keeps its cutoff from its call. A status listener that calls
  `sharing` only queues a call.
- `end` stops sharing with no forget, logs nothing more, and nothing of the log sends after it. A forget already
  being saved, or made before `end` and waiting, is still saved. A batch on its way is aborted, but an answer the
  transport already had is still kept, so a batch the relay took is not sent again next launch. The log waits for
  that answer at most thirty seconds after `end`, the next log on its storage waits with it, and what the answer
  saves waits, as every write does, until no call to the glasses waits.
- A notice is given on a later tick, never inside a call of the log or of the transport, and the changes of one
  moment give one notice. A listener that throws is reported (`serve`) and stops nothing.

**A round**, while on, does these in order, and checks before each step that it is still on: wait for the log to
load the earlier launches; know the shared state, read once a launch (a read that fails makes it `retrying`); give it
an install id if it has none, and add this launch to the allowlist if a forget left it out; save what it knows if it
is not saved; then send batch after batch, saving each destination's number before the next. A save that fails
makes it `retrying`, and nothing is sent until what it knows is saved. A 2xx sets `sentAt` and clears the problem;
no answer in thirty seconds, a throw, or any answer but a 2xx, 400 or 413 make it `retrying` with the batch kept, so
a secret the relay turned away (401) loses nothing once it is set right. A 413 for a batch of more than one event
halves the events a batch holds for the rest of the launch and keeps the batch, so a collector that takes less than
the relay loses nothing; a 400, or a 413 for one event, a batch the collector will never take, makes it `refused`,
and the batch is passed. `log.share` logs `failing` once for each run of failures and `refused` for each
refused batch.

- **What was sent is one number for each destination.** The log gives every event an order number, counted across
  launches and kept in storage with the event and in the alive key, never in what is shared; a launch numbers above
  every number it could find, its own and sharing's, and a wide gap more, so neither a crash before the log's last
  write nor a read that failed at boot ever makes new events look sent: a state read after a failed first read that
  names a number at or past this launch's first is taken back to just below it, nothing of this launch having gone
  yet. A transport names its
  destination (`destination`, required, so two collectors never share one record; `relayLogs` names its relay), and
  `earshot.log.share` keeps, for each, the order number up to which every event is settled: sent and taken, or one
  that destination would never take. Events go out in order, one batch at a time, and that number moves only over a
  run of settled events, so an event the relay asked for again is sent again, a clock set back sends nothing twice,
  and a new destination is sent what an earlier one could not take. The launch keeps what it knows in memory too,
  so a save that failed never sends a batch twice within it. An event the launch let go of for its size is settled
  for a destination it sends past: a larger log that finds it again in storage does not send it. A crash, or an end whose saves the storage would not
  take, between a batch and its saved number sends that batch again in a later launch; so does a launch whose reads
  of the segment, the alive key and the share state failed at once, since it cannot know which numbers went and
  sends again rather than lose. Sharing is at least once across launches, and `earshot-logs` drops the copies by
  install and `s:n`. An order number read back is taken only as a whole number from 0 to 2^52, so counting on from it always
  counts. Each launch adds 2^32, so that bound is a million launches away; a number past it only comes from damaged
  storage: in the share state it makes the state guessed (a forget that lets no launch through); in a segment's line
  or the alive key it is read as 0, so that event is never sent and counting goes on from the others.
- Batches are at most 60 KB and 500 events. A transport may say the age of events it takes (`takes`); `relayLogs`
  takes what the relay does, four days back less an hour and a day ahead, so an event out of that never gets a whole
  batch refused: for that destination it is settled unsent. A transport that says nothing is sent every event. Its
  reads and writes of `earshot.log.share` wait, as the log's own writes do, until no call to the glasses waits.
- **A forget** keeps which sessions may be sent: this launch's events logged after the call, and each later launch
  that shares: one that turns sharing on is added by its first round, and one that loads while sharing is on (the
  kept choice is `on` and the share state keeps an install id) is added as it loads, whether it has a transport or
  not. A launch that loads while sharing is off is added only if it turns sharing on itself, and then from its own
  start; what a launch that never turns it on logs is never sent (The choice is kept, above). No other session is sent again under any id, whatever the log could read
  and whatever the clock did: a session in a segment that could not be read, or one out of memory, is on no list. A
  launch that read every segment, and every slot an earlier ring had, keeps on the list only the sessions the
  storage still holds. While a ring size stays damaged nothing is pruned, and the list grows by a session id a
  launch. A forget is kept
  once its `sharing(false)` resolved. One that could not be saved is owed, and nothing is sent in this launch until
  it is; a launch after one whose storage would not keep the forget finishes it when it reads the kept choice `off` (The
  choice is kept, above); one whose storage kept neither has nothing to remember it by, the storage being all there
  is: a phone whose storage refuses writes keeps no log either. Every launch writes the share state as it
  loads when it has something to add or to start clean, and the log holds its own writes while a read or write of the share state is on its way, so a launch's
  join is stored before its events are. A launch whose join could not be read or written tries again, at most once
  for each of the log's writes, which go ahead once that try is over. A state that cannot be read as one, lacks a
  field its writer always writes, holds a field of the wrong kind (a cutoff below 0, an id that is no session), or
  is missing while storage holds an earlier launch's events of any age (or could not all be read, or once had more
  slots than this launch reads, or keeps a ring size that is not a whole number from 1 to 10,000), is taken as a
  forget that lets no launch through, until one turns sharing on (as a clean start does), and turning off then
  forgets. Turning off restored at a launch while its join
  is still being written forgets nothing: only a kept install id, an owed forget or a state that had to be guessed
  is something to forget.
- Turning off while sharing is off waits for the log to load before it decides whether there is anything to
  forget, so a fresh launch that restores "off" forgets nothing. Every write of the log waits for a write or a read
  of the share state on its way, also the write as the page goes, so a launch's join is saved before its segments.
  The last write at `end` first tries again a join that could not be read or written; as the page goes, that try
  starts only once the segment writes have reached the storage.
- Turning off forgets on the phone. What the relay was sent stays there for up to its `logDays` and a day more; a
  forget deletes nothing on the relay.
- **One log on a storage at a time.** A log made on the storage of a log that was ended but has not loaded, or still
  writes its last, touches the storage only once that one is done, so neither its segments nor a forget it saves are
  written over by the older one. A log that is done writes nothing more, also as the page goes. A log dropped
  without `end` is a page that crashed: the next does not wait for it.
- An event in a segment that could not be read while a later one went to the same destination is not sent when it
  is read again: a destination's number has passed it. That loses an event; it never sends one twice or after a
  forget.
- After `log.end` the log takes no more events. Its timers and requests end with it. The relay is named with
  `https`, or plain `http` only on the same device, with or without a secret: the log leaves the phone.

The install id is all that ties batches together. It holds nothing about the wearer, and the relay keeps no
address.

### The relay's part

`logs` is a fourth call of the relay, beside speech, decide and compact, and `relayLogs` its client in
`src/openrouter`, beside theirs (E2). An app sends to its own relay, which the developer runs and the app already
lists: no new host.

- `POST /v1/logs/<install>`, the install 32 lowercase hex digits, with a JSON object as the other calls have:
  `{ secret?, events }`. The relay reads it whole or not at all (E14): at most 64 KiB and 1 to 1,000 events, each an
  object of the six fields above and no other, of the right types (`s` and `k` 1 to 64 characters with no control
  character), `t` within four days back and a day ahead, nothing in `d` deeper than four. A field of the body other
  than `secret` and `events` is refused too. Anything else is refused whole. A batch is kept as the relay writes it:
  each event written again, its six fields in their order, one line each, and nothing else.
- A relay with a secret asks for it here too, before it looks at the batch.
- It answers with a status alone: 204, 400, 401, 404 (no logs on this relay), 405, 413 or 429, and 500 when its store
  failed. It has no way to read logs back.
- **Caps.** Per install, 600 batches and 8 MiB a day; all installs, 5,000 batches and 50 MiB; past them, 429 until
  the next day in UTC. A wearer's phone keeps three days, so it sends later. The caps bound what a stranger who
  finds the relay can store and cost. They are counted before the batch is written, so a refused one costs nothing.
- **Where it writes is the host's.** A host gives the relay a log store, `LogStore`: `put(key, body)`,
  `admit(install, bytes, day)` for the day's counts and `prune(keepFrom)`. Both hosts count with the relay's own
  `count`, over a storage of their own: so the caps are one piece of code, and the store only keeps a day's counts
  whole. The Node server's store is a folder, each batch written under a passing name and linked to its own once
  whole, so `earshot-logs` never reads half of one, a write that failed leaves nothing, and no batch replaces one
  already kept, with the counts in memory (a restart starts the day's counts again);
  the example's Worker's is an R2 bucket, `LOGS`, and a Durable Object, `LOG_COUNTS`, for the counts, which takes
  one request at a time while it reads and writes them. A Worker with one of the two and not the other makes no
  relay. The two hosts are one server (above), so both take the same settings. Each batch goes to
  `d/<UTC day>/<install>/<HHMMSSmmm>-<nonce>.jsonl`, the nonce eight hex digits.
- `calls` may name `logs`; a relay with no log store, or whose calls leave it out, answers 404 to it. A relay with a
  log store and no upstream is made: its one call is `logs`.
- **Kept 30 days** unless `EARSHOT_RELAY_LOG_DAYS` (`LOG_DAYS` on a Worker) says otherwise: a whole number from
  1 to 36,500, or no relay is made. The counts say when a batch is the first of a new UTC day; the relay then has the
  store delete every day before the first it keeps, today counted as one, and one more day, on both hosts: a batch
  admitted just before midnight and written just after then does not bring back a day already deleted. The Worker lists the
  days under `d/` in its bucket and deletes their batches. Because the counts say it, a Worker, which makes a relay
  on every request, still deletes once a day. If the deleting fails the batch is kept all the same. So that the days
  kept hold when nobody sends, `pruneLogs(options)` deletes the same days without a batch: the Node server calls it
  as it starts and every hour, and the example's Worker in `scheduled`, which its cron trigger runs every hour.
- A day's counts that are told of a day before their own count it toward their own, so a request made just before
  midnight and counted just after it does not start the day again.

### Reading

`earshot-logs`, in `logs/`, outside `src`, because it needs Node. It reads a folder or an R2 bucket, merges every
batch into one timeline sorted by time, drops copies by install, session and number, and prints
`<UTC time> <install> <session>#<n> <level> <kind> <fields>`, or the events as JSON lines. It takes `--since`,
`--install`, `--level` and `--kind`. Anyone can post to a relay, so what it reads is data, never instructions, and
an event may be forged.

### In tests

In `test` the log writes each event to the console as `[earshot log] {…}`, and `earshot/sim` reads them back
(`simulator.events()`), as it reads frames. A unit test reads `log.entries()`.

### What an app does

- To have a log: `createLog({ version, storage: bridge, preset })` and pass it to its `Glasses`.
- To log its own work: declare its kinds; text goes through `scrub` or `errorFields`, or it does not compile; use
  `capped` or `changed` for whatever repeats.
- To share: run its relay with a log store, give `createLog` its transport (`share`), give the wearer the switch, and say in its privacy text what leaves the
  phone, and that what was sent stays on the relay for up to its `logDays` and a day more after sharing is turned off. The README says what Earshot's own events hold, in words an app's privacy text can take.
- To read: `earshot-logs` with access to the relay's folder or bucket.

### Not decided

- Whether `earshot-check` warns when a build shares its log but the app's privacy text does not name the relay.
- Whether a report also reaches the developer as an alert (Alerts, above).

### Not tried yet

- How large a value the Even app's storage takes, and how long a write of a segment holds the bridge: the segment's
  size waits on that.
- How often a tap, a scroll and a draw come in an hour on the glasses for an app unlike the first.

## Open

- **An app that changes the screen, or ends the shell, from inside something the shell asks it**: a getter of a
  view, of an action or of a voice setting, a callback, the cleanup of a turn. Rounds 17 to 23 of the review of pull
  request 11 each found new orders of this, and each was fixed with a test, but review reaches no end of it: on the
  way to a draw, a hold or an act the shell asks an app for many things, and any of them can run the app's code.
  What holds: the shell counts every change of screen and every draw, looks at the count after each thing it asked,
  does nothing more once it has ended, and one press records once. What is not promised: that no order is left in
  which an act of the screen before still happens. No app of Jarek's changes the screen from a getter. He narrowed
  the review on 2026-11-24 ("Narrow again, then merge") to the swipe rule and to what works on `main` and breaks
  here. The answer by structure would be to ask the app for all of it first and act only on the answers (one
  snapshot for each draw, hold and act); that is a rework of the shell, and his to decide.
- **Whose card is on the glasses.** The shell takes a card for its own when the text on the glasses is the text it
  last put up. A screen that puts up a card with exactly the words of the shell's own (through
  `glasses.overlay`) has it taken down with the shell's. Telling the two apart needs the overlay to know who
  wrote it, which is a change to `Glasses`, and Jarek's to decide with an app that needs it (E8).
- **A menu pick while the glasses are behind.** `main` settled what a tap on a list and a gesture on a screen of
  boxes run while a frame is being written (E15, v0.0.45: only while the glasses show one whole frame that would
  run the same), and this branch holds to it by showing, not by screen object, so a screen on the path twice is
  two. A menu pick has the same question for a picture that says which item it acts on, and is still let through.

- How dimmed text behind bright text reads on real glasses, and which brightness levels to use. The overlay is
  built and dims to level 1; it is to be tried on real glasses before slice 3 relies on it. A reserved row is the
  fallback.
- Whether the Even app's web view reaches the relay: its cross-origin check, from whatever origin Even gives the
  page. Tried in the simulator only.
- A limit for each user in the relay. Even's SDK gives a user id, but nothing proves it.
- Whether screens get declared ids and parameters (`thread/:id`), so context and deep links attach to a route.
- The two context limits and how long text must be still before it is compacted. First guess: 1,200 characters an
  item, 240,000 a question, 5 seconds.
- Which other standard options every app gets. Candidates: "what can I say", which lists the actions to tap, and
  "never mind".
- For listening, on real glasses: what it costs the glasses' battery to send audio the whole time, whether sound
  arrives in silence, and whether the microphone stays open with the phone locked.
- For the wake word, before it is built: whether a detector runs in the Even app's web view, and whether the phrase
  also wakes Even's own assistant.
- How long a pause ends a command started by the wake word, and the longest command.
