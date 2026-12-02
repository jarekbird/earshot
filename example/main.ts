import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import {
  action,
  alertsScreen,
  boxes,
  createLog,
  createStore,
  earshotCloud,
  errorFields,
  failureFields,
  evenPlace,
  fluxLive,
  Glasses,
  kind,
  Lifetime,
  LINE_HEIGHT,
  list,
  LIST_ROW_WIDTH,
  matchWords,
  oneLine,
  openRouter,
  relayLogs,
  Rolling,
  Router,
  SAMPLE_RATE,
  scriptedAlerts,
  scriptedLive,
  scriptedSpeech,
  SCREEN_WIDTH,
  scrub,
  Shell,
  SURE_AT,
  text,
  webPlace,
  wrapText,
  type Agent,
  type Alerts,
  type Audio,
  type LiveState,
  type NavigatorModel,
  type LogTransport,
  type PairingState,
  type Speaker,
} from 'earshot'

declare const EARSHOT_RELAY: string
declare const EARSHOT_TRACE: boolean
declare const EARSHOT_CLOUD: string
declare const EARSHOT_CLOUD_APP: string

interface Note {
  id: string
  title: string
  body: string
}

const notes: Note[] = [
  {
    id: 'welcome',
    title: 'Welcome',
    body: 'Earshot draws this list from one action and its targets. Swipe to move, tap to open, double tap to go back.',
  },
  { id: 'voice', title: 'Voice', body: 'Hold the touchpad and say what you want. Everything you can say is in the menu too.' },
  { id: 'long', title: 'A long note', body: Array.from({ length: 40 }, (_, n) => `Line ${n + 1} of a long note.`).join('\n') },
]
const targets = () => notes.map(note => ({ id: note.id, say: note.title, value: note }))
let taps = 0

const flags = new URLSearchParams(location.hash.slice(1))
const scripted = flags.get('say')?.split('|')
const secret = document.getElementById('secret') as HTMLInputElement
const STALE_MS = 3_000
const speech = () => {
  if (flags.has('live')) return scriptedLive(flags.get('live')!.split('|'))
  return EARSHOT_RELAY && secret.value ? fluxLive({ host: EARSHOT_RELAY, secret: secret.value, staleMs: STALE_MS }) : undefined
}

const STATES: readonly string[] = ['waiting', 'paired', 'expired', 'gone'] satisfies PairingState[]
const scriptedStates = flags.get('alerts')?.split('|')
const scriptedOnly = (states: string[]): states is PairingState[] => states.length > 0 && states.every(state => STATES.includes(state))
const alerts: Alerts | undefined = scriptedStates
  ? scriptedOnly(scriptedStates)
    ? scriptedAlerts(scriptedStates)
    : undefined
  : EARSHOT_CLOUD
    ? earshotCloud({ host: EARSHOT_CLOUD, app: EARSHOT_CLOUD_APP })
    : undefined
const pairingNote = document.getElementById('pairing')!
const paired = (id: string | null) => {
  pairingNote.textContent = id ? 'Paired. A server can now send this app’s alerts to your phone.' : 'Not paired.'
  if (EARSHOT_TRACE) console.info(`paired: ${id}`)
}

const kinds = {
  'notes.open': kind({ level: 'info', detail: true, fields: { notes: 'number' } }),
  'notes.add': kind({ level: 'info', fields: { notes: 'number' } }),
  'notes.relay': kind({ level: 'info', fields: { host: 'text' } }),
  'notes.remove': kind({ level: 'info', fields: { notes: 'number' } }),
  'notes.mic': kind({ level: 'info', fields: { open: 'boolean' } }),
  'notes.break': kind({ level: 'info', fields: { breaks: 'number' } }),
  'notes.report': kind({ level: 'info', fields: { notes: 'number' } }),
  'notes.heard': kind({ level: 'warn', fields: { outcome: ['failed'], ...failureFields } }),
  'notes.compact': kind({
    level: d => (d.outcome === 'failed' ? 'warn' : 'info'),
    fields: { outcome: ['done', 'failed'], ...failureFields },
  }),
}

const life = new Lifetime()
const bridge = await waitForEvenAppBridge()
const store = createStore([evenPlace(bridge), webPlace()])
const preset = flags.has('log') ? 'development' : EARSHOT_TRACE && !flags.has('shipped') ? 'test' : 'production'
const logsTo = (said: string) => relayLogs({ host: EARSHOT_RELAY, ...(said ? { secret: said } : {}) })
const share: LogTransport | undefined = EARSHOT_RELAY
  ? { ...logsTo(''), send: (install, lines, signal) => logsTo(secret.value).send(install, lines, signal) }
  : undefined
const log = createLog({
  version: 'example',
  storage: bridge,
  kinds,
  preset,
  groups: { notes: 'detail' },
  maxEvents: 2_000,
  maxDays: 7,
  ...(share ? { share } : {}),
})
life.own(() => log.end())
if (EARSHOT_RELAY) log.add('notes.relay', { host: scrub(new URL(EARSHOT_RELAY).host, 60) })
const glasses = new Glasses(life, bridge, { trace: EARSHOT_TRACE, log })
const sharing = document.getElementById('share') as HTMLInputElement
const shared = document.getElementById('shared')!
const reporting = document.getElementById('report') as HTMLButtonElement
reporting.addEventListener('click', async () => {
  log.add('notes.report', { notes: notes.length })
  const report = await log.bundle()
  const saved = document.getElementById('reported') as HTMLAnchorElement
  saved.href = URL.createObjectURL(new Blob([report], { type: 'application/x-ndjson' }))
  saved.download = 'earshot-example-report.jsonl'
  saved.textContent = 'Save the report'
  if (EARSHOT_TRACE)
    console.info(`report: ${report.split('\n')[0]} ${report.includes('"k":"notes.report"') ? 'with' : 'without'} notes.report`)
})
life.own(glasses.onMic(open => log.changed('mic', 'notes.mic', { open })))
sharing.disabled = !EARSHOT_RELAY
sharing.addEventListener('change', () => {
  if (EARSHOT_TRACE) console.info(`sharing: ${sharing.checked ? 'on' : 'off'}`)
  log.sharing(sharing.checked).catch(() => (shared.textContent = '(still forgetting: it will finish before sharing again)'))
})
life.own(
  log.onShareChange(() => {
    const { on, sentAt, problem } = log.shareStatus
    const kept = log.entries().length
    shared.textContent = on
      ? `${problem ? `(${problem})` : sentAt ? `(sent ${new Date(sentAt).toLocaleTimeString()})` : ''} ${kept} events kept`
      : ''
    if (EARSHOT_TRACE) console.info(`shared: ${on ? (problem ?? (sentAt ? 'sent' : 'on')) : 'off'}, ${kept} events kept`)
  }),
)
const sharer = action({
  id: 'share',
  say: 'Share logs',
  risk: 'confirm',
  hint: 'Turns sending this app’s log to its developer on or off',
  blocked: () => (EARSHOT_RELAY ? null : 'This build has no relay'),
  run: () => {
    sharing.checked = !sharing.checked
    sharing.dispatchEvent(new Event('change'))
  },
})
const calls = (host: string, said: string) => ({ said, service: openRouter({ host, ...(said ? { secret: said } : {}) }) })
const relayed = EARSHOT_RELAY ? { host: EARSHOT_RELAY, made: calls(EARSHOT_RELAY, secret.value) } : undefined
const service = (from: NonNullable<typeof relayed>) => {
  if (from.made.said !== secret.value) from.made = calls(from.host, secret.value)
  return from.made.service
}

const open = action({
  id: 'open',
  say: 'Open note',
  risk: 'safe',
  hint: 'Shows one note to read',
  targets,
  run: note => {
    log.add('notes.open', { notes: notes.length })
    router.open({ id: 'note', view: () => text({ title: note.title, body: note.body }) })
  },
})

const remove = action({
  id: 'delete',
  say: 'Delete note',
  risk: 'confirm',
  targets,
  run: note => {
    notes.splice(notes.indexOf(note), 1)
    log.add('notes.remove', { notes: notes.length })
  },
})

const send = action({ id: 'send', say: 'Send', risk: 'safe', blocked: () => 'Nothing to send', run: () => {} })

const count = action({
  id: 'count',
  say: 'Count a tap',
  risk: 'safe',
  run: () => {
    taps++
    shell.redraw()
  },
})

const counter = action({
  id: 'counter',
  say: 'Tap counter',
  risk: 'safe',
  run: () =>
    router.open({
      id: 'counter',
      view: () =>
        boxes(
          [
            { id: 'title', x: 0, y: 0, w: SCREEN_WIDTH, h: LINE_HEIGHT, text: 'Tap counter', brightness: 2 },
            { id: 'count', x: 0, y: 2 * LINE_HEIGHT, w: SCREEN_WIDTH, h: LINE_HEIGHT, text: `Taps: ${taps}` },
          ],
          { on: { tap: count } },
        ),
    }),
})

const heard: Record<Speaker, number> = { self: 0, other: 0, unknown: 0 }
const seconds = (bytes: number) => `${Math.floor(bytes / (SAMPLE_RATE * 2))} s`
let breaks = 0
const said = new Map<number, string>()
let words: LiveState = 'on'
const WHO: Record<Speaker, string> = { self: 'You', other: 'They', unknown: 'Someone' }
const WORDS: Record<LiveState, string> = { on: '', down: '\nNo words for now', refused: '\nWords are off' }
const listened = () =>
  `You: ${seconds(heard.self)}\nOthers: ${seconds(heard.other)}\nUnknown: ${seconds(heard.unknown)}\nBreaks: ${breaks}${[...said.values()].map(line => `\n${line}`).join('')}${glasses.micOpen ? WORDS[words] : '\nNot hearing'}`

const listen = action({
  id: 'listen',
  say: 'Listen',
  risk: 'safe',
  hint: 'Shows how long each speaker has been heard',
  run: () =>
    router.open({
      id: 'listen',
      view: () => text({ title: 'Listening', body: listened(), end: true }),
      enter: life => {
        heard.self = heard.other = heard.unknown = 0
        breaks = -1
        said.clear()
        words = 'on'
        let shown = listened()
        const say = speech()?.start(
          life,
          turn => {
            said.set(turn.id, `${WHO[turn.speaker]}: ${turn.words}${turn.final ? (turn.cut ? ' (cut)' : '') : ' ...'}`)
            show()
          },
          state => {
            words = state
            show()
          },
        )
        const show = () => {
          if (shown === listened()) return
          shown = listened()
          shell.redraw()
        }
        life.own(
          glasses.listen(sound => {
            heard[sound.speaker] += sound.pcm.length
            if (sound.gap) {
              breaks++
              log.capped('breaks', { max: 5, windowMs: 60_000 }, 'notes.break', { breaks })
            }
            say?.(sound)
            show()
          }),
        )
        life.own(glasses.onMic(show))
        life.own(() => said.clear())
      },
    }),
})

const alerting = alerts
  ? [
      action({
        id: 'alerts',
        say: 'Alerts',
        risk: 'safe',
        hint: 'Pairs the phone, so alerts from a server reach the glasses whatever is in front',
        run: () =>
          router.open(
            alertsScreen({
              alerts,
              store,
              redraw: () => shell.redraw(),
              changed: paired,
              words: { noPhoneApp: phoneApp => `First time? Get ${phoneApp} at` },
            }),
          ),
      }),
    ]
  : []

const router: Router = new Router({
  home: {
    id: 'notes',
    actions: () => [open, remove, counter, listen, ...alerting, send, sharer],
    context: () => `A list of ${notes.length} notes`,
    view: () => list({ title: glasses.micLeftOn ? 'The microphone may still be on' : 'Earshot example', action: open, empty: 'No notes' }),
  },
})

life.own(
  glasses.onInput(input => {
    if (input.kind !== 'exit') return
    router.close()
    life.end()
  }),
)

const compacted = async (words: string, limit: number, from: NonNullable<typeof relayed>) => {
  try {
    const short = await service(from).compact(words, limit)
    log.add('notes.compact', { outcome: 'done' })
    return short
  } catch (error) {
    log.add('notes.compact', { outcome: 'failed', ...errorFields(error) })
    throw error
  }
}
const rolling = new Rolling(life, relayed ? { compact: (words, limit) => compacted(words, limit, relayed) } : {})
for (const note of notes) rolling.add(open, note.id, note.body)
const takeNote: Agent = heard => {
  const [, body] = /^remember (.+)/i.exec(heard.words) ?? []
  if (!body) return { kind: 'notMine' }
  const note = { id: `said${notes.length}`, title: wrapText(oneLine(body), LIST_ROW_WIDTH)[0].trimEnd() || body, body }
  notes.push(note)
  log.add('notes.add', { notes: notes.length })
  rolling.add(open, note.id, note.body)
  return { kind: 'handled', say: 'Saved' }
}

const noted = (model: NavigatorModel): NavigatorModel => ({
  async choose(question, life) {
    const chances = await model.choose(question, life)
    const counted = (id: string) => question.options.filter(option => option.id === id || option.same === id)
    const chance = (id: string) => counted(id).reduce((sum, option) => sum + (chances[option.id] ?? 0), 0)
    const [top] = question.options
      .filter(option => option.action !== undefined && option.same === undefined)
      .sort((a, b) => chance(b.id) - chance(a.id))
    if (top && chance(top.id) > 0)
      console.log(`decided: ${top.action}${top.target ? ` ${top.target}` : ''}${chance(top.id) >= SURE_AT ? '' : ' (not sure)'}`)
    return chances
  },
})
const hears = scripted
  ? { transcribe: scriptedSpeech(scripted), model: noted(matchWords) }
  : relayed && {
      transcribe: async (audio: Audio, turn?: Lifetime) => {
        try {
          return await service(relayed).transcribe(audio, turn)
        } catch (error) {
          log.add('notes.heard', { outcome: 'failed', ...errorFields(error) })
          throw error
        }
      },
      model: noted({ choose: (question, turn) => service(relayed).model.choose(question, turn) }),
    }
const shell: Shell = new Shell(
  life,
  glasses,
  router,
  hears
    ? { voice: { ...hears, agents: [takeNote], otherwise: 'Something to remember as a new note', instead: 'Keep as a note', rolling } }
    : {},
)
life.own(glasses.onMicLeftOn(() => shell.redraw()))

document.getElementById('status')!.textContent = hears
  ? 'Hold the touchpad and say what you want.'
  : 'This build has no voice: it was packed without a relay.'
