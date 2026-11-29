# Earshot

Voice-first app framework for Even G2 glasses. Design and slices: `docs/design.md`. `AGENTS.md` links here. `src` is the
framework; `check` is the build-time store check, `sim` drives Even's simulator for tests and `relay` is the server
that holds the developer's key. `installed` tests the package as an app gets it, and compiles the README's examples
against it. `check`, `sim` and the relay's Node server need Node.

## Rules

Checks cite these IDs. Changing one needs Jarek's OK. A rule is what every feature must obey. What one feature or one
module must do is no rule: it is written in `docs/design.md` and held by its tests. An ID that left is not used again.

- **E1** Only `src/glasses` imports the Even SDK. The rest runs anywhere.
- **E2** The framework connects only to hosts the app lists: it holds no address of its own, and only
  `src/openrouter` and `src/flux` open a connection. Speech-to-text, live speech, the navigator's model and compaction
  are transports an app can replace.
- **E3** Every action is reachable by touch. Voice is never the only way.
- **E4** The navigator's model sits behind one interface with an offline stand-in. Tests and demos call no outside
  service.
- **E5** A target the user chose is found again by id when the action runs. One that left is reported, never guessed.
- **E6** A target marked private never leaves the device.
- **E7** What a screen starts ends with it.
- **E8** An API is added only with an app that uses it, in the same slice.
- **E9** Every input a screen takes is an action, so voice can do whatever touch can.
- **E10** Double tap goes up. The stack is the path from home to the screen on show, never a history. A screen opens
  as a child of the one on show; a jump from anywhere (an action of the app, a rolling item, an alert) replaces the
  path.
- **E14** Input that Earshot could not read in full runs nothing. A gesture, a pick or a value it does not know,
  cannot parse, or stopped reading before the end of, is no input: never a default, never a guess.
- **E15** A touch acts only on what the glasses are known to show: not on a row a notice still covers, and not as
  the answer to a question that is not on show yet.
- **E21** Every action says its risk, and none is taken for safe. One that is not `safe` never runs on the
  navigator's word alone: when words chose it, also through a list they led to, it asks first and only a tap
  confirms.

- **E19** A change that breaks an app written against the last version is Jarek's to allow. He is asked before it is
  built, or told as soon as it is found, and the pull request lists what an app must change. A break is what stops
  an app that follows the last version's README and types: a removed or renamed name, a newly required setting, a
  changed default or documented behaviour, a raised Node or SDK need. A new optional setting is not one. _A test
  holds what an app has (`docs/api.json`: each name of each way in, the commands, the Node and the SDK it needs)
  and fails when something went. A changed shape or behaviour it cannot see: that part is prose._

## Code rules

- **C1** No comments, except tool directives and one-line notes of external facts the code cannot express.
- **C2** Delete, never bypass: a replaced path goes in the same change, with its tests and docs.
- **C3** A bug fix comes with a test that fails on the old code.

## Process

This is the maintainer's own process. A contribution from outside follows `CONTRIBUTING.md`: the rules above bind it,
and this section and the skills are not its to run.

Follow skill `develop` for every feature and fix; it reviews with skill `review-loop` and ends with skill `release`.
Write each test first and see it fail. `npm run check` before every commit.
Nothing reaches `main` but through a pull request with every required check green, and no agent merges on its own. When
Jarek corrects an agent, make the correction a check, as high up as it can go: architecture, types, then tests. What
it asks of one feature or one module is written in `docs/design.md`, never added to the rules; propose a rule only for
what every feature must obey. The repository is public: no secrets, and nothing about the apps that use it beyond what
their own READMEs say.
