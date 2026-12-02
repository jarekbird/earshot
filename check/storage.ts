import { childrenOf, isNode, isScript, program, type Node } from './tree.js'

const WINDOWS = ['window', 'globalThis', 'self']
const WATCHED = new Set(['localStorage', 'Object', ...WINDOWS])
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
const PAGE = /\.html?$/i
const OPENING = /<!--|<([a-z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi
const RAW = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])
const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
const HANDLER = /^on[a-z]+$/i
const SCRIPT_TYPE = /^(?:module|(?:text|application)\/(?:javascript|ecmascript))?$/i
const PLAIN = /\blocalStorage\s*\.\s*setItem\s*\(/g

interface Script {
  code: string
  from: number
}

interface Scope {
  whole: Set<string>
  inner: Set<string>
  innerOf: readonly unknown[]
}

const text = (node: unknown): string | null =>
  isNode(node) && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null

const isMember = (node: unknown): node is Node => isNode(node) && node.type === 'MemberExpression'

const named = (member: Node): string | null =>
  member.computed
    ? text(member.property)
    : isNode(member.property) && member.property.type === 'Identifier'
      ? (member.property.name as string)
      : null

const isGlobal = (node: unknown, names: readonly string[], hidden: ReadonlySet<string>): boolean =>
  isNode(node) && node.type === 'Identifier' && names.includes(node.name as string) && !hidden.has(node.name as string)

const isLocalStorage = (node: unknown, hidden: ReadonlySet<string>): boolean =>
  isGlobal(node, ['localStorage'], hidden) || (isMember(node) && named(node) === 'localStorage' && isGlobal(node.object, WINDOWS, hidden))

function bound(pattern: unknown, out: Set<string>): void {
  if (!isNode(pattern)) return
  if (pattern.type === 'Identifier') out.add(pattern.name as string)
  else if (pattern.type === 'ObjectPattern')
    for (const property of pattern.properties as Node[]) bound(property.value ?? property.argument, out)
  else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements as unknown[]) bound(element, out)
  else if (pattern.type === 'RestElement') bound(pattern.argument, out)
  else if (pattern.type === 'AssignmentPattern') bound(pattern.left, out)
}

function inBlock(statements: readonly unknown[], out: Set<string>): void {
  for (const given of statements) {
    if (!isNode(given)) continue
    const statement = given.type.startsWith('Export') && isNode(given.declaration) ? given.declaration : given
    if (statement.type === 'VariableDeclaration' && statement.kind !== 'var')
      for (const one of statement.declarations as Node[]) bound(one.id, out)
    if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') bound(statement.id, out)
    if (statement.type === 'ImportDeclaration') for (const one of statement.specifiers as Node[]) bound(one['local'], out)
  }
}

function inFunction(scope: Node, out: Set<string>): void {
  const pending = childrenOf(scope)
  while (pending.length) {
    const node = pending.pop() as Node
    if (node.type === 'VariableDeclaration' && node.kind === 'var') for (const one of node.declarations as Node[]) bound(one.id, out)
    if (!FUNCTIONS.has(node.type) && node.type !== 'StaticBlock') pending.push(...childrenOf(node))
  }
}

function declares(node: Node): Scope {
  const scope: Scope = { whole: new Set(), inner: new Set(), innerOf: [] }
  if (FUNCTIONS.has(node.type)) {
    for (const param of node.params as unknown[]) bound(param, scope.whole)
    if (node.type === 'FunctionExpression') bound(node.id, scope.whole)
    inFunction(node, scope.inner)
    scope.innerOf = [node.body]
  } else if (node.type === 'Program' || node.type === 'StaticBlock') {
    inFunction(node, scope.whole)
    inBlock(node.body as unknown[], scope.whole)
  } else if (node.type === 'BlockStatement') inBlock(node.body as unknown[], scope.whole)
  else if (node.type === 'SwitchStatement') {
    inBlock(
      (node.cases as Node[]).flatMap(one => one.consequent as unknown[]),
      scope.inner,
    )
    scope.innerOf = node.cases as unknown[]
  } else if (node.type === 'ForStatement') inBlock([node.init], scope.whole)
  else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') inBlock([node.left], scope.whole)
  else if (node.type === 'CatchClause') bound(node.param, scope.whole)
  return scope
}

function hiding(outer: ReadonlySet<string>, names: ReadonlySet<string>): ReadonlySet<string> {
  const own = [...names].filter(name => WATCHED.has(name) && !outer.has(name))
  return own.length ? new Set([...outer, ...own]) : outer
}

function targets(pattern: unknown): Node[] {
  if (!isNode(pattern)) return []
  if (pattern.type === 'MemberExpression') return [pattern]
  if (pattern.type === 'ObjectPattern')
    return (pattern.properties as Node[]).flatMap(property => targets(property.value ?? property.argument))
  if (pattern.type === 'ArrayPattern') return (pattern.elements as unknown[]).flatMap(targets)
  if (pattern.type === 'RestElement') return targets(pattern.argument)
  if (pattern.type === 'AssignmentPattern') return targets(pattern.left)
  return []
}

function writesIn(root: Node): number[] {
  const found: number[] = []
  const pending: Array<[Node, ReadonlySet<string>]> = [[root, new Set()]]
  while (pending.length) {
    const [node, outer] = pending.pop() as [Node, ReadonlySet<string>]
    const scope = declares(node)
    const hidden = hiding(outer, scope.whole)
    const within = hiding(hidden, scope.inner)
    if (node.type === 'CallExpression' && isMember(node.callee)) {
      const called = named(node.callee)
      const [first] = node.arguments as unknown[]
      const sets = called === 'setItem' && isLocalStorage(node.callee.object, hidden)
      const assigns = called === 'assign' && isGlobal(node.callee.object, ['Object'], hidden) && isLocalStorage(first, hidden)
      if (sets || assigns) found.push(node.start as number)
    }
    const written =
      node.type === 'AssignmentExpression' || node.type === 'ForInStatement' || node.type === 'ForOfStatement'
        ? targets(node.left)
        : node.type === 'UpdateExpression'
          ? targets(node.argument)
          : []
    for (const target of written) if (isLocalStorage(target.object, hidden)) found.push(target.start as number)
    for (const child of childrenOf(node).reverse()) pending.push([child, scope.innerOf.includes(child) ? within : hidden])
  }
  return found
}

const plainly = (code: string): number[] => [...code.matchAll(PLAIN)].map(match => match.index)

function typeOf(attributes: string): string {
  for (const [, name, double, single, bare] of attributes.matchAll(ATTRIBUTE))
    if (name.toLowerCase() === 'type') return (double ?? single ?? bare ?? '').trim()
  return ''
}

function handlers(attributes: string, from: number): Script[] {
  return [...attributes.matchAll(ATTRIBUTE)].flatMap(match => {
    const code = match[2] ?? match[3] ?? match[4]
    if (code === undefined || !HANDLER.test(match[1])) return []
    const quote = match[4] === undefined ? 1 : 0
    return [{ code, from: from + match.index + match[0].length - code.length - quote }]
  })
}

function inline(page: string): Script[] {
  const scripts: Script[] = []
  OPENING.lastIndex = 0
  for (let opening = OPENING.exec(page); opening; opening = OPENING.exec(page)) {
    const element = opening[1]?.toLowerCase()
    if (element) scripts.push(...handlers(opening[2], opening.index + 1 + opening[1].length))
    if (element && !RAW.has(element)) continue
    const from = opening.index + opening[0].length
    const close = page.slice(from).search(element ? new RegExp(`</${element}(?=[\\s/>])`, 'i') : /-->/)
    const to = close < 0 ? page.length : from + close
    if (element === 'script' && SCRIPT_TYPE.test(typeOf(opening[2]))) scripts.push({ code: page.slice(from, to), from })
    OPENING.lastIndex = to
  }
  return scripts
}

export function webWrites(file: string, content: string, parsed?: Node | null): number[] {
  const scripts = isScript(file)
    ? [{ code: content, from: 0, root: parsed }]
    : PAGE.test(file)
      ? inline(content).map(script => ({ ...script, root: undefined }))
      : []
  return scripts
    .flatMap(({ code, from, root }) => {
      const tree = root === undefined ? program(code) : root
      return (tree ? writesIn(tree) : plainly(code)).map(at => at + from)
    })
    .sort((a, b) => a - b)
}
