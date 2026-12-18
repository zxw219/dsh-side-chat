/**
 * Offline integration check. Build Plus first, then point DSH_EXTRACTED_ROOT at
 * a desktop app.asar snapshot containing dsh/node_modules/@deepseek-ai.
 * DSH_OFFICIAL_SIDECHAT and DSH_PLUS_ROOT optionally select package directories.
 * This runs the plugin lifecycle only. No real DOM, app, session or network.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import * as cordis from 'cordis'
import * as react from 'react'
import * as jsx from 'react/jsx-runtime'
import * as reactDom from 'react-dom'
import ts from 'typescript'

const { DSH_EXTRACTED_ROOT, DSH_OFFICIAL_SIDECHAT, DSH_PLUS_ROOT } = process.env
assert(DSH_EXTRACTED_ROOT, 'Set DSH_EXTRACTED_ROOT to an extracted DSH desktop snapshot')
const modules = join(DSH_EXTRACTED_ROOT, 'dsh/node_modules')
const client = '@deepseek-ai/dsh-client-'
const official = client + 'ui-sidechat'
const plus = 'dsh-side-chat-plus'
const quote = '@deepseek-ai/dsh-message-quotes'
const roots = {
  [official]: DSH_OFFICIAL_SIDECHAT ?? join(homedir(), '.dsh/profiles/desktop/node_modules', official),
  [plus]: DSH_PLUS_ROOT ?? fileURLToPath(new URL('../', import.meta.url)),
}
const read = (id, path = 'lib/client.js') => readFileSync(join(roots[id] ?? join(modules, id), path), 'utf8')
const version = id => JSON.parse(read(id, 'package.json')).version
const release = version(client + 'modules')
console.log('DSH', release, 'official', version(official), 'Plus', version(plus))

// These helpers are bundled into DSH's web shell rather than separate clients.
function createSnapshotStore(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    set(next) { value = next; notifySubscribers(listeners) },
  }
}
function notifySubscribers(listeners) {
  for (const fn of [...listeners]) fn()
}
const stores = { createSnapshotStore, notifySubscribers }

// The sidebar bundle does not export its registry. Run just the shipped registry
// source in memory to exercise actual priority, id checks and address matching.
function loadTabRegistry() {
  const source = read(client + 'ui-sidebar-right', 'src/client/tab-registry.ts')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  })
  const exports = {}
  const require = createRequire(import.meta.url)
  // Vitest depends on the same picomatch major as the rc.4 sidebar.
  const picomatch = createRequire(require.resolve('vitest'))('picomatch/posix')
  vm.runInNewContext(outputText, { exports, URL, require(id) {
    if (id === 'picomatch/posix') return picomatch
    if (id === client + 'store') return stores
    throw new Error('Unexpected sidebar dependency ' + id)
  } }, { filename: 'tab-registry.js' })
  return exports.SidebarRightTabRegistry
}

const SidebarRightTabRegistry = loadTabRegistry()

function loadClients(order, hosts, timers) {
  const target = { mode: 'queue', pendingQueue: [], load(item) { this.pendingQueue.push(item) } }
  const document = {
    querySelector: () => null,
    querySelectorAll: () => [...hosts],
    createElement: () => ({ dataset: {}, setAttribute() {}, remove() { hosts.delete(this) } }),
    head: { appendChild() {}, append() {} },
    body: { appendChild(node) { hosts.add(node) } },
  }
  const window = {
    __ModuleLoader__: target, document,
    setInterval(fn) { timers.add(fn); return fn },
    clearInterval(fn) { timers.delete(fn) },
  }
  const scope = vm.createContext({
    window, document, navigator: { languages: ['zh'] }, console, URL, AbortController, queueMicrotask,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, value: { items: [] } }) }),
  })
  const execute = id => vm.runInContext(read(id), scope, { filename: id + '/client.js' })
  execute(client + 'modules')
  const bootstrap = target.pendingQueue.shift()
  const api = bootstrap.factory()
  const ids = ['locale', 'ui-slots', 'ui-renderer', 'ui-session', 'ui-commands']
    .map(name => client + name).concat(quote, order)
  const statics = {
    react, 'react/jsx-runtime': jsx, 'react-dom': reactDom,
    'react-dom/client': { createRoot: () => ({ render() {}, unmount() {} }) },
    '@deepseek-ai/cordis': cordis, [client + 'store']: stores, [client + 'ui-primitives']: {},
  }
  const system = api.createClientModuleSystem(target, { id: bootstrap.id, exports: api }, {
    staticModules: Object.entries(statics).map(([id, value]) => ({ id, factory: () => value })),
    loadBundle: async url => { throw new Error('Unexpected bundle request ' + url) },
    boot: {
      rev: 'test', release: { version: release },
      entries: ids.map(id => ({ id, url: '/' + id + '.js', rev: 'test', platform: 'web' })),
      batches: [{ phase: 'application', url: '/batch.js', rev: 'test', entries: ids }],
    },
  })
  for (const id of ids) execute(id)
  return system
}

async function check(order) {
  const hosts = new Set()
  const timers = new Set()
  const system = loadClients(order, hosts, timers)
  const ctx = new cordis.Context()
  try {
    const { LocaleRuntime } = await system.import(client + 'locale')
    const { SlotRegistry } = await system.import(client + 'ui-renderer')
    // Sibling fibers matter: parent provisions would let plugins access
    // services they never injected, hiding Cordis errors during activation.
    const host = (await ctx.plugin({ apply() {} })).ctx
    const locale = new LocaleRuntime(host, undefined, { languages: ['zh'] })
    host.provide('locale', locale)
    const slots = new SlotRegistry(host)
    const selection = 'conversation.chat.selection-actions'
    slots.register({ name: 'root', children: {
      'shell.overlay': { kind: 'list', scope: 'root' },
      'settings.section': { kind: 'list', scope: 'root' },
      'conversation.chat.text-interaction': { kind: 'keyed', scope: 'session' },
      'conversation.user.text.node': { kind: 'keyed', scope: 'session', inline: true },
      'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
      'sidebar.right.pane.tab.title': { kind: 'keyed', scope: 'session' },
    } }, () => null)
    const main = { id: 'main', openState: 'open', retainedBy: { mainView: 1 } }
    const binding = { ctx: host, sessionId: main.id, session: createSnapshotStore(main) }
    const calls = []
    const sessions = {
      list: createSnapshotStore({ byId: { main } }),
      retainInfo: () => binding.session, binding: () => binding, scope: () => host,
      subagentAddress: () => undefined, using: (id, options, use) => use({ binding }),
      async fork({ sessionId, origin, onCreated }) {
        calls.push(['fork', sessionId, origin])
        onCreated('child')
      },
    }
    host.provide('sessions', sessions)
    host.provide('remoteAccess', {})
    await ctx.plugin(await system.import(client + 'ui-session'))
    // This is a separate Cordis service in rc.4: reading it without an
    // explicit injection must fail, even though uiSession is available.
    host.provide('uiSession.sessionStatus', createSnapshotStore(new Map()))
    const publish = ctx.uiSession.registerPendingInteraction(() => 1)
    const tabs = new SidebarRightTabRegistry(host)
    const { CommandUiRuntime } = await system.import(client + 'ui-commands')
    let slash
    host.provide('inputTriggers', {
      registerSource(source) { slash = source; return () => { slash = undefined } },
    })
    const remoteCommands = { list: async () => ({ ok: true, value: [] }) }
    host.provide('remote', { $on() {}, commands: remoteCommands })
    host.provide('remote.commands', remoteCommands)
    await ctx.plugin(CommandUiRuntime)
    const resources = new Map()
    host.provide('conversation', {})
    const noOpRegistry = { register: () => () => {} }
    host.provide('uiConversation', { userText: noOpRegistry, interactions: noOpRegistry })
    host.provide('resources', {
      register(provider) {
        assert(!resources.has(provider.protocol))
        resources.set(provider.protocol, provider)
        return () => resources.delete(provider.protocol)
      },
    })
    host.provide('sidebarRightTabs', tabs)
    host.provide('sidebarRight', {
      mounted: createSnapshotStore(main.id),
      openResourceIn(id, address) { calls.push(['resource', id, address, tabs.claim(address).kind]) },
      openTab(kind) { calls.push(['tab', kind]) },
    })

    const active = new Map()
    async function load(id) {
      const fiber = await ctx.plugin(await system.import(id))
      assert(fiber.committed, id + ' failed to activate')
      active.set(id, fiber)
    }
    async function unload(id) {
      await active.get(id).dispose()
      active.delete(id)
    }
    async function verify() {
      const hasOfficial = active.has(official)
      const hasPlus = active.has(plus)
      const current = { sessionId: main.id }
      const signal = new AbortController().signal
      const candidates = await slash.candidates(current, { signal, query: 'side', position: 'leading' })
      const commands = new Set(candidates.map(entry => entry.name))
      assert.equal(commands.has('side'), hasOfficial)
      assert.equal(commands.has('side-plus'), hasPlus)
      assert.equal(resources.has('sidechat'), hasOfficial)
      assert.equal(tabs.get('sidechat')?.id, hasOfficial ? official : undefined)
      const plusId = plus + '/side-chat'
      assert.equal(tabs.get(plus)?.id, hasPlus ? plusId : undefined)
      const native = slots.entries(selection)
      const hasQuote = active.has(quote)
      assert.equal(native.length, Number(hasPlus && hasQuote))
      assert.equal(slots.entries('conversation.chat.text-interaction').length, Number(hasQuote))
      const bodies = Array.from(slots.entries('sidebar.right.pane.tab'), e => e.options.key)
      assert.deepEqual(bodies.sort(), [hasOfficial && official, hasPlus && plusId].filter(Boolean).sort())
      assert.equal(slots.entries('sidebar.right.pane.tab.title').length, Number(hasOfficial))
      assert.equal(slots.entries('sidechat.conversation').length, Number(hasOfficial))
      assert.equal(slots.entries('shell.overlay').length, Number(hasOfficial))
      const settings = slots.entries('settings.section')
      assert.equal(settings.length, Number(hasPlus))
      assert.equal(hosts.size, Number(hasPlus))
      assert.equal(timers.size, Number(hasPlus))
      for (const language of ['en', 'zh']) {
        locale.setLocale(language)
        assert.equal(locale.bind('sidechat')('command') !== 'command', hasOfficial)
        assert.equal(locale.bind(plus)('ask.new') !== 'ask.new', hasPlus)
      }
      calls.length = 0
      if (hasOfficial) {
        assert.equal(await slash.matchEnter(current, '/side', signal, { attachments: 0 }), 'handled')
        // The official command schedules its fork without returning a Promise.
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(calls, [
          ['fork', main.id, 'side'],
          ['resource', main.id, 'dsh-resource://sidechat/session/child', 'sidechat'],
        ])
      }
      if (hasPlus) {
        const { store } = settings[0].inject()
        assert.equal(settings[0].options.id, plus)
        const body = slots.entries('sidebar.right.pane.tab').find(e => e.options.key === plusId)
        assert.equal(body.inject().store, store)
        assert.equal(store.getSnapshot().nativeSelection, hasQuote)
        if (hasQuote) {
          assert.equal(native[0].options.id, plus + '.selection')
          assert.equal(native[0].inject().plusStore, store)
        }
        calls.length = 0
        assert.equal(await slash.matchEnter(current, '/side-plus', signal, { attachments: 0 }), 'handled')
        assert.deepEqual(calls, [['tab', plus]])
        assert.equal(store.getSnapshot().panel.open, true)
        store.closePanel()
        assert.equal(store.getSnapshot().current, main.id)
        const clear = publish({ sessionId: main.id, key: 'q', kind: 'question', questions: [{ id: 1 }] }, async () => {})
        assert.equal(store.getSnapshot().mainQuestion?.[0].id, 1)
        clear()
        assert.equal(store.getSnapshot().mainQuestion, null)
      }
    }
    // Losing the Quote plugin should restore the Plus fallback without
    // disturbing either side chat's slot, command or session binding.
    await load(quote)
    for (const id of order) { await load(id); await verify() }
    for (const id of [quote, ...order]) {
      await unload(id)
      await verify()
      await load(id)
      await verify()
    }
    for (const id of [...order].reverse().concat(quote)) { await unload(id); await verify() }
    console.log('PASS', order.join(' then '), '(activate, disable, re-enable, dispose)')
  } finally {
    await ctx.fiber.dispose()
    await system.dispose()
  }
}

await check([official, plus])
await check([plus, official])
