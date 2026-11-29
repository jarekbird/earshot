import { describe, expect, it } from 'vitest'
import { action, UNREAD, type Action } from './action.js'
import { Lifetime } from './lifetime.js'
import {
  MAX_OPTIONS,
  matchWords,
  navigator,
  questionFor,
  QUESTION_LIMIT,
  SAME,
  SURE_AT,
  WROTE,
  type Heard,
  type Question,
} from './navigator.js'
import type { RollingItem } from './rolling.js'

const back = action({ id: 'back', say: 'Go back', risk: 'safe', run: () => {} })
const home = action({ id: 'home', say: 'Go home', risk: 'safe', run: () => {} })
const notes = [
  { id: 'welcome', say: 'Welcome', value: 1 },
  { id: 'voice', say: 'Voice', value: 2 },
]
const open = action({ id: 'open', say: 'Open note', risk: 'safe', hint: 'To read a note', targets: () => notes, run: () => {} })
const remove = action({ id: 'delete', say: 'Delete note', risk: 'safe', targets: () => notes, run: () => {} })
const refresh = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => {} })
const item = (from: typeof open, target: string, context = ''): RollingItem => ({
  action: from,
  target,
  say: `${from.say}: ${notes.find(note => note.id === target)!.say}`,
  context,
})
const heard = (words: string, more: Partial<Heard> = {}): Heard => ({
  words,
  actions: [open, remove, refresh, back, home],
  rolling: [item(open, 'voice', 'About hold to talk'), item(remove, 'welcome')],
  hasNext: true,
  ...more,
})
const says = (question: Question) => question.options.map(option => option.say)

describe('the question', () => {
  it("offers Earshot's own options, then the actions in the app's order, each with its choices, then the rolling items", () => {
    const elsewhere = action({
      id: 'thread',
      say: 'Open thread',
      risk: 'safe',
      targets: () => [{ id: 't1', say: 'Billing', value: 1 }],
      run: () => {},
    })
    const rolling = [
      { action: elsewhere, target: 't1', say: 'Open thread: Billing', context: '' },
      item(open, 'voice', 'About hold to talk'),
    ]
    expect(says(questionFor(heard('x', { rolling })).question)).toEqual([
      'Go back',
      'Go home',
      'Not a navigation command',
      'None of these',
      'Open note (show the list)',
      'Open note: Welcome',
      'Open note: Voice',
      'Delete note (show the list)',
      'Delete note: Welcome',
      'Delete note: Voice',
      'Refresh',
      'Open thread: Billing',
    ])
  })

  it('offers a choice once: one that is also a rolling item keeps the text that tells it from the others', () => {
    const { question } = questionFor(heard('x'))
    expect(says(question).filter(say => say === 'Open note: Voice')).toHaveLength(1)
    expect(question.options.find(option => option.say === 'Open note: Voice')!.context).toBe('About hold to talk')
    expect(question.options.find(option => option.say === 'Open note: Welcome')!.context).toBe('To read a note')
  })

  it('E6: never offers a private choice, and leaves the action for touch to pick it', () => {
    const secret = action({
      id: 'unlock',
      say: 'Unlock',
      risk: 'safe',
      targets: () => [{ id: 'k', say: 'The spare key', value: 1, private: true }],
      run: () => {},
    })
    expect(says(questionFor(heard('x', { actions: [secret], rolling: [] })).question)).toEqual([
      'Not a navigation command',
      'None of these',
      'Unlock',
    ])
  })

  it('names the one choice of an action that has a single choice, and not the action alone', () => {
    const allow = action({
      id: 'allow',
      say: 'Allow',
      risk: 'safe',
      targets: () => [{ id: 'r1', say: 'Run the migration', value: 1 }],
      run: () => {},
    })
    const none = action({ id: 'deny', say: 'Deny', risk: 'safe', targets: () => [], run: () => {} })
    expect(says(questionFor(heard('x', { actions: [allow, none], rolling: [] })).question).slice(2)).toEqual([
      'Allow: Run the migration',
      'Deny',
    ])
  })

  it('offers passing the words on only when another agent follows, in the words the app gives', () => {
    expect(says(questionFor(heard('x', { hasNext: false })).question)).not.toContain('Not a navigation command')
    expect(says(questionFor(heard('x', { otherwise: 'A note to remember' })).question)[2]).toBe('A note to remember')
  })

  it('carries the words, what is on the screen, and the context of an action and of an item', () => {
    const { question } = questionFor(heard('open voice', { screen: 'A list of two notes' }))
    expect(question.words).toBe('open voice')
    expect(question.screen).toBe('A list of two notes')
    const context = (say: string) => question.options.find(option => option.say === say)!.context
    expect(context('Open note (show the list)')).toBe('To read a note')
    expect(context('Open note: Voice')).toBe('About hold to talk')
    expect(context('Refresh')).toBeUndefined()
  })

  it('tells the model what an item from another screen does, when the item has no text of its own', () => {
    const elsewhere = action({
      id: 'thread',
      say: 'Open thread',
      risk: 'safe',
      hint: 'Shows one conversation',
      targets: () => [
        { id: 't1', say: 'Billing', value: 1 },
        { id: 't2', say: 'Ana', value: 2 },
      ],
      run: () => {},
    })
    const rolling = [
      { action: elsewhere, target: 't1', say: 'Open thread: Billing', context: '' },
      { action: elsewhere, target: 't2', say: 'Open thread: Ana', context: 'She asked about Friday' },
      item(remove, 'welcome'),
    ]
    const { question } = questionFor(heard('x', { actions: [refresh, back, home], rolling }))
    const context = (say: string) => question.options.find(option => option.say === say)!.context
    expect(context('Open thread: Billing')).toBe('Shows one conversation')
    expect(context('Open thread: Ana')).toBe('She asked about Friday')
    expect(context('Delete note: Welcome')).toBeUndefined()
  })

  it('names the action and the target each option would run, so a model of the app tells options apart without reading their words', () => {
    const { question } = questionFor(heard('x'))
    const runs = (say: string) => {
      const { action, target } = question.options.find(option => option.say === say)!
      return [action, target]
    }
    expect(runs('Open note: Voice')).toEqual(['open', 'voice'])
    expect(runs('Open note (show the list)')).toEqual(['open', undefined])
    expect(runs('Refresh')).toEqual(['refresh', undefined])
    expect(runs('Go back')).toEqual(['back', undefined])
    expect(runs('Delete note: Welcome')).toEqual(['delete', 'welcome'])
    expect(runs('None of these')).toEqual([undefined, undefined])
    expect(runs('Not a navigation command')).toEqual([undefined, undefined])
  })

  it('names them for an item from another screen too', () => {
    const elsewhere = action({
      id: 'thread',
      say: 'Open thread',
      risk: 'safe',
      targets: () => [{ id: 't1', say: 'Billing', value: 1 }],
      run: () => {},
    })
    const rolling = [{ action: elsewhere, target: 't1', say: 'Open thread: Billing', context: '' }]
    const { question } = questionFor(heard('x', { rolling }))
    expect(question.options.find(option => option.say === 'Open thread: Billing')).toMatchObject({ action: 'thread', target: 't1' })
  })

  it('gives every option its own id', () => {
    const { question } = questionFor(heard('x'))
    expect(new Set(question.options.map(option => option.id)).size).toBe(question.options.length)
  })

  it('leaves out the oldest rolling items when the model can take no more options', () => {
    const many = Array.from({ length: 400 }, (_, n) => ({ ...item(open, 'voice'), say: `Open note: ${n}` }))
    const { question } = questionFor(heard('x', { actions: [refresh, back, home], rolling: many }))
    expect(question.options.length).toBe(MAX_OPTIONS)
    expect(question.options.at(-1)!.say).toBe(`Open note: ${MAX_OPTIONS - 5 - 1}`)
  })

  it('sends only the name of the oldest items once the question is as long as it may be', () => {
    const text = 'x'.repeat(100_000)
    const rolling = [0, 1, 2, 3].map(n => ({ ...item(open, 'voice', text), say: `Open note: ${n}` }))
    const { question } = questionFor(heard('x', { actions: [refresh, back, home], rolling }))
    const sent = question.options.filter(option => option.say.startsWith('Open note: ')).map(option => option.context?.length ?? 0)
    expect(sent).toEqual([100_000, 100_000, 0, 0])
    expect(sent.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(QUESTION_LIMIT)
  })

  it('counts what an action does toward that length too, when it stands in for the text of an item', () => {
    const wordy = action({ id: 'wordy', say: 'Open', risk: 'safe', hint: 'x'.repeat(100_000), targets: () => notes, run: () => {} })
    const rolling = [0, 1, 2, 3].map(n => ({ action: wordy, target: 'voice', say: `Open: ${n}`, context: '' }))
    const { question } = questionFor(heard('x', { actions: [refresh, back, home], rolling }))
    const sent = question.options.filter(option => option.say.startsWith('Open: ')).map(option => option.context?.length ?? 0)
    expect(sent).toEqual([100_000, 100_000, 0, 0])
  })
})

describe('the navigator', () => {
  const answering = (pick: (question: Question) => Record<string, number>) => navigator({ choose: async question => pick(question) })

  it("hands the model the turn's lifetime, so what it asks for can end with the turn", async () => {
    const life = new Lifetime()
    const got: unknown[] = []
    const agent = navigator({
      choose: async (_question, turn) => {
        got.push(turn)
        return {}
      },
    })
    await agent({ words: 'go back', actions: [], rolling: [], hasNext: false, life })
    expect(got).toEqual([life])
  })
  const idOf = (question: Question, say: string) =>
    question.options.find(option => option.say === say || option.say === `${say} (show the list)`)!.id

  it('is sure of the option the model gives a high enough chance', async () => {
    expect(await answering(q => ({ [idOf(q, 'Open note: Voice')]: SURE_AT, [idOf(q, 'Refresh')]: 1 - SURE_AT }))(heard('x'))).toEqual({
      kind: 'sure',
      action: 'open',
      target: 'voice',
    })
    expect(await answering(q => ({ [idOf(q, 'Refresh')]: 0.9 }))(heard('x'))).toEqual({ kind: 'sure', action: 'refresh' })
    expect(await answering(q => ({ [idOf(q, 'Go back')]: 0.9 }))(heard('x'))).toEqual({ kind: 'sure', action: 'back' })
  })

  describe('an option said by its very words', () => {
    const never = navigator({
      choose: async () => {
        throw new Error('the model was asked')
      },
    })

    it('is chosen without asking the model, whatever case and punctuation the words came with', async () => {
      expect(await never(heard('Go back!'))).toEqual({ kind: 'sure', action: 'back' })
      expect(await never(heard('refresh.'))).toEqual({ kind: 'sure', action: 'refresh' })
      expect(await never(heard('"Open note: Voice"'))).toEqual({ kind: 'sure', action: 'open', target: 'voice' })
    })

    it('is the action alone when only the action was named, so its list is shown', async () => {
      expect(await never(heard('Open note.'))).toEqual({ kind: 'sure', action: 'open' })
    })

    it('is that same option when its whole text was said, the words that say it shows a list too', async () => {
      expect(await never(heard('Open note (show the list)'))).toEqual({ kind: 'sure', action: 'open' })
      expect(await never(heard('open note, show the list.'))).toEqual({ kind: 'sure', action: 'open' })
    })

    it('takes nothing away from a name the app gave: a target whose name ends like the list hint needs its whole name', async () => {
      const asked: string[] = []
      const asks = navigator({
        choose: async question => {
          asked.push(question.words)
          return {}
        },
      })
      const pick = action({
        id: 'pick',
        say: 'Pick',
        risk: 'safe',
        targets: () => [
          { id: 'a', say: 'Alpha (show the list)', value: 1 },
          { id: 'b', say: 'Beta', value: 2 },
        ],
        run: () => {},
      })
      const hears = (words: string) => heard(words, { actions: [pick, back, home], rolling: [] })
      await asks(hears('Pick Alpha'))
      expect(asked).toEqual(['Pick Alpha'])
      expect(await never(hears('Pick: Alpha (show the list)'))).toEqual({ kind: 'sure', action: 'pick', target: 'a' })
      expect(await never(hears('Pick'))).toEqual({ kind: 'sure', action: 'pick' })
    })

    it('still goes to the model when the words only hold a name, or name two options', async () => {
      const asked: string[] = []
      const asks = navigator({
        choose: async question => {
          asked.push(question.words)
          return {}
        },
      })
      await asks(heard('please go back now'))
      const twin = action({ id: 'again', say: 'Refresh', risk: 'safe', run: () => {} })
      await asks(heard('Refresh', { actions: [refresh, twin, back, home] }))
      await asks(heard('!'))
      expect(asked).toEqual(['please go back now', 'Refresh', '!'])
    })

    it('never takes the words for one of its own two answers', async () => {
      const asked: string[] = []
      const asks = navigator({
        choose: async question => {
          asked.push(question.words)
          return {}
        },
      })
      await asks(heard('None of these'))
      await asks(heard('Not a navigation command'))
      expect(asked).toHaveLength(2)
    })

    it('runs what the option stands for, when it counts as another', async () => {
      const choose = Object.assign(action({ id: 'choose', say: 'Choose this one', risk: 'safe', run: () => {} }), {
        [SAME]: () => ({
          listed: open,
          action: 'open',
          target: 'welcome',
          told: () => ({ private: false, say: 'Welcome', label: open.say, hint: open.hint, risk: open.risk }),
          after: (kept: boolean) => kept && ('kept' as const),
          row: notes[0],
          left: () => false,
        }),
      })
      expect(await never(heard('Choose this one.', { actions: [open, choose, back, home], rolling: [] }))).toEqual({
        kind: 'sure',
        action: 'open',
        target: 'welcome',
      })
    })
  })

  it('passes the words on, or stops, when the model says so', async () => {
    expect(await answering(q => ({ [idOf(q, 'Not a navigation command')]: 0.9 }))(heard('x'))).toEqual({ kind: 'notMine' })
    expect(await answering(q => ({ [idOf(q, 'None of these')]: 0.9 }))(heard('x'))).toEqual({ kind: 'none' })
  })

  it('gives the likeliest few to choose from when no option is likely enough', async () => {
    const verdict = await answering(q => ({
      [idOf(q, 'Open note: Voice')]: 0.4,
      [idOf(q, 'Delete note: Welcome')]: 0.3,
      [idOf(q, 'Refresh')]: 0.2,
      [idOf(q, 'Open note')]: 0.16,
      [idOf(q, 'Delete note')]: 0.05,
    }))(heard('x'))
    expect(verdict).toEqual({
      kind: 'unsure',
      candidates: [
        { action: 'open', target: 'voice', say: 'Open note: Voice' },
        { action: 'delete', target: 'welcome', say: 'Delete note: Welcome' },
        { action: 'refresh', say: 'Refresh' },
      ],
    })
  })

  describe('two options that would do the same thing', () => {
    const standingFor = (target: string | undefined) =>
      Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
        [SAME]: () =>
          target === undefined
            ? undefined
            : {
                listed: open,
                action: 'open',
                target,
                told: () => ({
                  private: false,
                  say: notes.find(note => note.id === target)?.say ?? '',
                  label: open.say,
                  hint: open.hint,
                  risk: open.risk,
                }),
                after: (kept: boolean) => kept && ('kept' as const),
                row: notes[0],
                left: () => false,
              },
      })
    const withThis = (target: string | undefined) => heard('x', { actions: [open, remove, refresh, standingFor(target), back, home] })

    it('do not count as one when the row "choose this one" stands for is one the app keeps to itself, though a rolling item of that action and row is offered and reads the same: nothing tells the model which row is under the cursor', () => {
      const kept = Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
        [SAME]: () => ({
          listed: open,
          action: 'open',
          target: 'voice',
          told: () => ({ private: true, say: 'Voice', label: open.say, hint: open.hint, risk: open.risk }),
          after: (kept: boolean) => kept && ('kept' as const),
          row: notes[0],
          left: () => false,
        }),
      })
      const { question, stood } = questionFor(heard('x', { actions: [refresh, kept, back, home], rolling: [item(open, 'voice')] }))
      const choose = question.options.find(option => option.say === 'Choose this one')
      expect([says(question).includes('Open note: Voice'), choose?.same, stood.get(choose?.id ?? '')?.target]).toEqual([
        true,
        undefined,
        'voice',
      ])
    })

    it('do not count as one when neither the action of the list nor the one that offers the row by its name could say what it asks: two things that could not be read are not thereby the same', () => {
      const rows = () => [{ id: 'soup', say: 'Soup', value: 1 }]
      const listed = action({ id: 'cook', say: 'Cook', risk: 'safe', targets: rows, run: () => {} })
      const reached = action({ id: 'cook', say: 'Cook', risk: 'safe', targets: rows, run: () => {} })
      Object.defineProperty(reached, 'risk', {
        get: () => {
          throw new Error('not just now')
        },
      })
      const standing = Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
        [SAME]: () => ({
          listed,
          action: 'cook',
          target: 'soup',
          told: () => ({ private: false, say: 'Soup', label: 'Cook', hint: undefined, risk: UNREAD }),
          after: (kept: boolean) => kept && ('kept' as const),
          row: notes[0],
          left: () => false,
        }),
      })
      const { question } = questionFor(heard('x', { actions: [reached, standing, back, home], rolling: [] }))
      expect([says(question).includes('Cook: Soup'), question.options.find(option => option.say === 'Choose this one')?.same]).toEqual([
        true,
        undefined,
      ])
    })

    it('do not count as one when the row under the cursor could not say what it is called: the question is built all the same', () => {
      const standing = Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
        [SAME]: () => ({
          listed: open,
          action: 'open',
          target: 'welcome',
          told: () => ({ private: false, say: UNREAD, label: open.say, hint: open.hint, risk: open.risk }),
          after: (kept: boolean) => kept && ('kept' as const),
          row: notes[0],
          left: () => false,
        }),
      })
      const { question } = questionFor(heard('x', { actions: [open, standing, back, home], rolling: [] }))
      expect([
        says(question).includes('Open note: Welcome'),
        question.options.find(option => option.say === 'Choose this one')?.same,
      ]).toEqual([true, undefined])
    })

    it('do not count as one, and the row gives way to no name said outright, when the row under the cursor could not say whether the app keeps it to itself: it is then taken to be kept, and the row by name, which the action offers as it is now, is another choice', async () => {
      const unsure = Object.assign(action({ id: 'this', say: 'Open note: Welcome', risk: 'safe', run: () => {} }), {
        [SAME]: () => ({
          listed: open,
          action: 'open',
          target: 'welcome',
          told: () => ({ private: UNREAD, say: 'Welcome', label: open.say, hint: open.hint, risk: open.risk }),
          after: (kept: boolean) => kept && ('kept' as const),
          row: notes[0],
          left: () => false,
        }),
      })
      let asked = 0
      const agent = navigator({ choose: async () => (asked++, {}) })
      const hears = heard('Open note: Welcome', { actions: [open, unsure, back, home], rolling: [] })
      const { question } = questionFor(hears)
      expect(question.options.filter(option => option.same !== undefined)).toEqual([])
      return expect(Promise.resolve(agent(hears)).then(verdict => [verdict.kind, asked])).resolves.toEqual(['none', 1])
    })

    it('take out of the question the option built from the very row that turned out to be kept, and a vote for it means nothing', async () => {
      const row = { id: 'welcome', say: 'Welcome', private: false }
      const listed: Action = {
        id: 'open',
        say: 'Open note',
        risk: 'safe',
        blocked: () => null,
        targets: () => [row, { id: 'voice', say: 'Voice', private: false }],
        run: async () => ({ done: true }),
      }
      const kept = (hidden: boolean) =>
        Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
          [SAME]: () => ({
            listed,
            action: 'open',
            target: 'welcome',
            row,
            told: () => ({ private: false, say: 'Welcome', label: 'Open note', hint: undefined, risk: 'safe' as const }),
            after: () => hidden && ('kept' as const),
          }),
        })
      const wrote = (now: boolean) => (now ? { line: 'Selected: Welcome', whole: 'Selected: Welcome' } : undefined)
      const hears = (hidden: boolean) =>
        ({
          ...heard('x', { actions: [listed, kept(hidden), back, home], rolling: [], screen: 'Selected: Welcome' }),
          [WROTE]: wrote,
        }) as Heard
      const named = questionFor(hears(false)).question.options.find(option => option.say === 'Open note: Welcome')?.id ?? ''
      const { question } = questionFor(hears(true))
      const agent = navigator({ choose: async () => ({ [named]: 1 }) })
      expect([
        named !== '',
        says(question).includes('Open note: Welcome'),
        says(question).includes('Open note: Voice'),
        question.screen,
      ]).toEqual([true, false, true, undefined])
      expect(await agent(hears(true))).toEqual({ kind: 'none' })
    })

    it.each([
      ['the line where it is all there is', 'Selected: Welcome', 'Selected: Welcome', undefined],
      ['nothing where an agent wrote something else of the screen', 'Selected: Welcome', 'Kitchen inventory', 'Kitchen inventory'],
      ['nothing where what is written only ends as the line does', 'Selected: Welcome', 'Welcome', 'Welcome'],
      [
        'the line and the break before it',
        'Notes of the week\nSelected: Welcome',
        'Notes of the week\nSelected: Welcome',
        'Notes of the week',
      ],
      ['the line from what an agent wrote around it', 'Selected: Welcome', 'Notes\nSelected: Welcome\nKitchen', 'Notes\nKitchen'],
      [
        'only the line the shell added, where the app wrote one like it before',
        'Selected: Welcome\nNotes\nSelected: Welcome',
        'Selected: Welcome\nNotes\nSelected: Welcome',
        'Selected: Welcome\nNotes',
      ],
      [
        'the line the shell added from every copy of what it wrote, where an agent wrote that twice',
        'Notes\nSelected: Welcome',
        'Notes\nSelected: Welcome\nNotes\nSelected: Welcome\nKitchen',
        'Notes\nNotes\nKitchen',
      ],
      [
        'every line like it where what the shell wrote is no longer there as it was',
        'Notes\nSelected: Welcome',
        'Selected: Welcome\nSelected: Welcome\nKitchen',
        'Kitchen',
      ],
    ] as const)(
      'take out of what the model is told of the screen, for a row that turned out to be kept, %s',
      (_what, whole, screen, left) => {
        const kept = Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
          [SAME]: () => ({
            listed: open,
            action: 'open',
            target: 'welcome',
            row: notes[0],
            left: () => false,
            told: () => ({ private: true, say: 'Welcome', label: open.say, hint: open.hint, risk: open.risk }),
            after: () => 'kept' as const,
          }),
        })
        const hears = {
          ...heard('x', { actions: [open, kept, back, home], rolling: [], screen }),
          [WROTE]: () => ({ line: 'Selected: Welcome', whole }),
        }
        expect(questionFor(hears as Heard).question.screen).toBe(left)
      },
    )

    it("leave in the question a row of the same names that another action offers and does not keep to itself, when the row under the cursor is kept: that row is the other action's to tell, as on `main`", () => {
      const listed = action({
        id: 'open',
        say: 'Open note',
        risk: 'safe',
        targets: () => notes.map(note => ({ ...note, private: true })),
        run: () => {},
      })
      const kept = Object.assign(action({ id: 'this', say: 'Choose this one', risk: 'safe', run: () => {} }), {
        [SAME]: () => ({
          listed,
          action: 'open',
          target: 'welcome',
          told: () => ({ private: true, say: 'Welcome', label: 'Open note', hint: undefined, risk: 'safe' as const }),
          row: notes[0],
          left: () => false,
          after: () => 'kept' as const,
        }),
      })
      const { question } = questionFor(heard('x', { actions: [open, kept, back, home], rolling: [] }))
      expect(says(question).includes('Open note: Welcome')).toBe(true)
    })

    it('count as one: a vote the model split between them is one vote, and what runs is the option that names it', async () => {
      const split = answering(q => ({
        [idOf(q, 'Choose this one')]: 0.45,
        [idOf(q, 'Open note: Welcome')]: 0.45,
        [idOf(q, 'Refresh')]: 0.1,
      }))
      expect(await split(withThis('welcome'))).toEqual({ kind: 'sure', action: 'open', target: 'welcome' })
    })

    it('count as one when the model voted for the one that stands for the other alone', async () => {
      const one = answering(q => ({ [idOf(q, 'Choose this one')]: 0.9 }))
      expect(await one(withThis('welcome'))).toEqual({ kind: 'sure', action: 'open', target: 'welcome' })
    })

    it('are never both in the list to choose from', async () => {
      const unsure = answering(q => ({
        [idOf(q, 'Choose this one')]: 0.3,
        [idOf(q, 'Open note: Welcome')]: 0.3,
        [idOf(q, 'Refresh')]: 0.3,
      }))
      expect(await unsure(withThis('welcome'))).toEqual({
        kind: 'unsure',
        candidates: [
          { action: 'open', target: 'welcome', say: 'Open note: Welcome' },
          { action: 'refresh', say: 'Refresh' },
        ],
      })
    })

    it('are both still put to the model, each in its own words', () => {
      expect(says(questionFor(withThis('welcome')).question).filter(say => /Choose this one|Open note: Welcome/.test(say))).toEqual([
        'Open note: Welcome',
        'Choose this one',
      ])
    })

    it('are told to the model: the one names the other it counts toward, so a wrapper of the model can add them up as the navigator does', () => {
      const { options } = questionFor(withThis('welcome')).question
      const named = options.find(option => option.say === 'Open note: Welcome')!
      expect(options.find(option => option.say === 'Choose this one')!.same).toBe(named.id)
      expect(options.filter(option => option.same !== undefined)).toHaveLength(1)
      expect(questionFor(withThis('gone')).question.options.filter(option => option.same !== undefined)).toEqual([])
    })

    it('stay one when the model it asked changed the question it was handed', async () => {
      const meddling = navigator({
        choose: async question => {
          const chosen = { [idOf(question, 'Choose this one')]: 0.45, [idOf(question, 'Open note: Welcome')]: 0.45 }
          for (const option of question.options) delete option.same
          return chosen
        },
      })
      expect(await meddling(withThis('welcome'))).toEqual({ kind: 'sure', action: 'open', target: 'welcome' })
    })

    it('are two when the other is not in the question: an action that stands for nothing offered runs as itself', async () => {
      const one = answering(q => ({ [idOf(q, 'Choose this one')]: 0.9 }))
      expect(await one(withThis('gone'))).toEqual({ kind: 'sure', action: 'this' })
      expect(await one(withThis(undefined))).toEqual({ kind: 'sure', action: 'this' })
    })

    it('are two for another row: only the row an action stands for is counted with it', async () => {
      const split = answering(q => ({ [idOf(q, 'Choose this one')]: 0.45, [idOf(q, 'Open note: Voice')]: 0.45 }))
      expect((await split(withThis('welcome'))).kind).toBe('unsure')
    })
  })

  it('asks even about a single candidate that is not likely enough, and never lists its own two answers', async () => {
    expect(await answering(q => ({ [idOf(q, 'Refresh')]: 0.5, [idOf(q, 'None of these')]: 0.3 }))(heard('x'))).toEqual({
      kind: 'unsure',
      candidates: [{ action: 'refresh', say: 'Refresh' }],
    })
  })

  it('follows the likeliest of its own two answers when nothing else is likely at all', async () => {
    expect(await answering(q => ({ [idOf(q, 'Not a navigation command')]: 0.5, [idOf(q, 'None of these')]: 0.45 }))(heard('x'))).toEqual({
      kind: 'notMine',
    })
    expect(await answering(q => ({ [idOf(q, 'None of these')]: 0.5, [idOf(q, 'Refresh')]: 0.1 }))(heard('x'))).toEqual({ kind: 'none' })
  })

  it('treats an option that was not offered, or no answer, as no match', async () => {
    expect(await answering(() => ({ o999: 1 }))(heard('x'))).toEqual({ kind: 'none' })
    expect(await answering(() => ({}))(heard('x'))).toEqual({ kind: 'none' })
  })
})

describe('the offline stand-in', () => {
  const offline = navigator(matchWords)

  it('picks the option whose words were said', async () => {
    expect(await offline(heard('open voice'))).toEqual({ kind: 'sure', action: 'open', target: 'voice' })
    expect(await offline(heard('Please REFRESH now'))).toEqual({ kind: 'sure', action: 'refresh' })
    expect(await offline(heard('open note'))).toEqual({ kind: 'sure', action: 'open' })
    expect(await offline(heard('go back'))).toEqual({ kind: 'sure', action: 'back' })
  })

  it('is unsure between options that match as well as each other', async () => {
    const verdict = await offline(heard('note'))
    expect(verdict.kind === 'unsure' && verdict.candidates.map(candidate => candidate.say)).toEqual(['Open note', 'Delete note'])
  })

  it('matches the name of an action, not the words that say it shows a list', async () => {
    const { question } = questionFor(heard('show the list'))
    expect(await matchWords.choose(question)).toEqual({ [question.options.find(option => option.role === 'pass')!.id]: 1 })
  })

  it('passes on words that match nothing, or stops when no agent follows', async () => {
    expect(await offline(heard('what is the weather'))).toEqual({ kind: 'notMine' })
    expect(await offline(heard('what is the weather', { hasNext: false }))).toEqual({ kind: 'none' })
  })
})
