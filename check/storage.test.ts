import { describe, expect, it } from 'vitest'
import { webWrites } from './storage.js'

const writes = (code: string, file = 'dist/app.js') => webWrites(file, code).map(at => code.slice(at, at + 21))
const count = (code: string, file = 'dist/app.js') => webWrites(file, code).length

describe("what a build writes to the web view's storage itself", () => {
  it('finds each write to localStorage, and where it is', () => {
    expect(writes('const a = 1; localStorage.setItem("relay-secret", value)')).toEqual(['localStorage.setItem('])
    expect(count('window.localStorage.setItem(`units`, units)')).toBe(1)
    expect(count('globalThis["localStorage"].setItem("a", 1); self.localStorage?.setItem(key, 2)')).toBe(2)
    expect(count('localStorage.theme = "dark"; localStorage[key] = 2; localStorage.count++')).toBe(3)
  })

  it('finds values handed to localStorage all at once', () => {
    expect(count('Object.assign(localStorage, { pairing: "fixture", units })')).toBe(1)
    expect(count('Object.assign(window.localStorage, settings)')).toBe(1)
    expect(count('Object.assign(settings, localStorage)')).toBe(0)
    expect(count('function f(Object) { Object.assign(localStorage, settings) }')).toBe(0)
  })

  it('finds a write made by taking a value apart', () => {
    expect(count('[localStorage.pairing] = [value]')).toBe(1)
    expect(count('({ token: localStorage["relay-credential"], ...localStorage.rest } = record)')).toBe(2)
    expect(count('for (localStorage.last of names) {}')).toBe(1)
  })

  it('leaves indexedDB alone: what writes there cannot be told in a built bundle, by a name alone', () => {
    expect(count('const open = indexedDB.open("favorites"); open.onupgradeneeded = () => open.result.createObjectStore("favorites")')).toBe(
      0,
    )
    expect(count('db.transaction("drafts", "readwrite").objectStore("drafts").delete(key)')).toBe(0)
    expect(
      count('const native = { createObjectStore: name => bridge.setLocalStorage(name, "{}") }; native.createObjectStore("drafts")'),
    ).toBe(0)
  })

  it('finds a write however many writes to the Even app’s storage the build also makes', () => {
    expect(count('await bridge.setLocalStorage("units", units); localStorage.setItem("relay", token)')).toBe(1)
  })

  it('takes a read, a removal and a look whether storage is there for no write', () => {
    expect(count('const old = localStorage.getItem("pairing"); await store.set("pairing", old)')).toBe(0)
    expect(count('localStorage.removeItem("pairing"); localStorage.clear()')).toBe(0)
    expect(count('show(typeof indexedDB !== "undefined", "localStorage" in window, localStorage.length)')).toBe(0)
  })

  it('leaves sessionStorage alone, which promises one session and no more', () => {
    expect(count('sessionStorage.setItem("draft", text)')).toBe(0)
  })

  it('takes a thing of the app’s own that is only named like the browser’s for no storage of the browser', () => {
    expect(count('driver.localStorage.setItem("pairing", value)')).toBe(0)
    expect(count('function save(localStorage) { localStorage.setItem("k", 1) }')).toBe(0)
    expect(count('const localStorage = evenBacked(); localStorage.setItem("k", 1)')).toBe(0)
    expect(count('function f(window) { window.localStorage.setItem("k", 1) }')).toBe(0)
    expect(count('function f(window) {} localStorage.setItem("k", 1)')).toBe(1)
  })

  it('lets a name of the build’s own hide the browser’s only where that name reaches', () => {
    expect(count('if (preview) { const localStorage = fake; localStorage.setItem("p", "v") } localStorage.setItem("live", "v")')).toBe(1)
    expect(count('if (a) { const localStorage = adapter } else { localStorage.setItem("theme", theme) }')).toBe(1)
    expect(count('{ const window = otherWindow; consume(window) } window.localStorage.setItem("relay", token)')).toBe(1)
    expect(count('for (const localStorage of adapters) localStorage.setItem("k", 1); localStorage.setItem("k", 1)')).toBe(1)
    expect(count('try { go() } catch (localStorage) { localStorage.setItem("k", 1) } localStorage.setItem("k", 1)')).toBe(1)
    expect(count('function f() { if (a) { var localStorage = adapter } localStorage.setItem("k", 1) }')).toBe(0)
    expect(count('class Adapter { static { var localStorage = {} } } localStorage.setItem("live", "v")')).toBe(1)
    expect(count('function init(value = localStorage.setItem("theme", "dark")) { var localStorage }')).toBe(1)
    expect(count('switch (localStorage.setItem("p", "f")) { case undefined: const localStorage = {}; break }')).toBe(1)
    expect(count('function init(localStorage, value = localStorage.setItem("theme", "dark")) {}')).toBe(0)
  })

  it('does not follow a write through a value that holds the storage', () => {
    expect(count('const place = s => ({ write: (k, t) => (s ?? localStorage).setItem(k, t) })')).toBe(0)
  })

  it('does not follow a write through a function that gives the storage, as a store’s web place makes its own', () => {
    expect(count('const place = () => { const web = () => localStorage; return { write: (k, t) => web().setItem(k, t) } }')).toBe(0)
  })

  it('reads the scripts written into a page, and nothing a page only says in its words or its comments', () => {
    const page =
      '<p><code>localStorage.setItem("shown", 1)</code></p><!-- <script>localStorage.setItem("ghost", 1)</script> -->' +
      '<script type="application/json">{"say": "localStorage.setItem(1)"}</script>' +
      '<textarea><script>localStorage.setItem("sample", "text")</script></textarea>' +
      '<script data-label="a > b" type="module">localStorage.setItem("module", 1)</script><SCRIPT>localStorage.setItem("kept", "v")</SCRIPT>' +
      '<script data-type="bootstrap">localStorage.theme = "dark"</script>'
    expect(writes(page, 'dist/index.html')).toEqual(['localStorage.setItem(', 'localStorage.setItem(', 'localStorage.theme = '])
  })

  it('reads a script whole, also where it holds the signs a page marks a comment with', () => {
    const page = '<script>const start = "<!--"; localStorage.setItem("live", "text"); const end = "-->";</script>'
    expect(count(page, 'dist/index.html')).toBe(1)
  })

  it('takes what a tag holds in a quoted attribute for no tag of its own', () => {
    const sample = `<button data-snippet='<script>localStorage.setItem("theme","dark")</script>'>Copy</button>`
    expect(count(sample, 'dist/index.html')).toBe(0)
    expect(count(`${sample}<script>localStorage.setItem("real", 1)</script>`, 'dist/index.html')).toBe(1)
    const label = '<p aria-label="Type into the <textarea>"></p><script>localStorage.setItem("relay", token)</script>'
    expect(count(label, 'dist/index.html')).toBe(1)
  })

  it('ends a part of a page that holds text at its own closing tag, not at one that only begins like it', () => {
    const page = '<textarea>Type </textarea-example><script>localStorage.setItem("sample", "text")</script></textarea>'
    expect(count(page, 'dist/index.html')).toBe(0)
  })

  it('reads what a page runs from an attribute when something happens, and still no attribute that only holds text', () => {
    const page = `<select onchange='localStorage.setItem("units", this.value)'></select><p data-onchange='localStorage.setItem("no", 1)'></p>`
    expect(writes(page, 'dist/index.html')).toEqual(['localStorage.setItem('])
    expect(count('<a onclick="localStorage.setItem(&quot;k&quot;, 1); return false">x</a>', 'dist/index.html')).toBe(1)
  })

  it('reads no script out of a file that is no page: what a help text or a source map says is not run', () => {
    const quoted = JSON.stringify({ help: '<script>localStorage.setItem("example", "v")</script>' })
    expect(count(quoted, 'dist/help.json')).toBe(0)
    expect(count(JSON.stringify({ sourcesContent: [quoted] }), 'dist/app.js.map')).toBe(0)
    expect(count('<script>localStorage.setItem("example", "v")</script>', 'dist/help.htm')).toBe(1)
  })

  it('still finds a plain write in a script it cannot read as JavaScript', () => {
    expect(count('localStorage.setItem("relay", token) }{')).toBe(1)
    expect(count('localStorage . setItem(name, value) }{')).toBe(1)
  })

  it('takes a name the build imports for the build’s own, not the browser’s', () => {
    expect(count('import { localStorage } from "./even-backed.js"; localStorage.setItem("k", 1)')).toBe(0)
  })
})
