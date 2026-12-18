import { afterEach, expect, test, vi } from 'vitest'
import type { Context, SidePendingInteraction } from '../context-types.ts'
import { api } from './api.ts'
import { appendDraft, pendingSource, type PlusCommandUi } from './compat.ts'
import { apply } from './index.tsx'

// Run the entry and its injected event handlers without mounting the desktop UI.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({}))
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render() {}, unmount() {} }) }))
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('the rc.4 pending feed never probes the removed status service, even when the session has no question', () => {
  const subscribe = vi.fn(() => () => {})
  const items = new Map<string, SidePendingInteraction>()
  const ui = {
    pendingInteractions: { getSnapshot: () => items, subscribe },
    get sessionStatus(): never { throw new Error('not injected') },
  }
  const source = pendingSource(ui)
  expect(source.read('main')).toBeUndefined()
  const listener = vi.fn()
  source.subscribe(listener)
  expect(subscribe).toHaveBeenCalledWith(listener)
  items.set('main', { kind: 'question', key: 'q', sessionId: 'main' })
  expect(source.read('main')?.key).toBe('q')
})

test('legacy status read and subscription are paired when the direct feed is absent', () => {
  const pendingInteraction: SidePendingInteraction = { kind: 'plan-review', key: 'p', sessionId: 'main' }
  const unsubscribe = vi.fn()
  const legacy = { getSnapshot: () => new Map([['main', { pendingInteraction }]]), subscribe: () => unsubscribe }
  const source = pendingSource({ sessionStatus: legacy })
  expect(source.read('main')).toBe(pendingInteraction)
  source.subscribe(() => {})()
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(pendingSource({}).read('main')).toBeUndefined()
})

test('bringing back text preserves native quote chips and respects a blocked draft, with the old composer as fallback', () => {
  const binding = { sessionId: 'main' }
  const scope = vi.fn(() => ({} as Context))
  const sessions = {
    list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
    scope, binding: () => binding,
  }
  const setDraft = vi.fn()
  const legacy = { for: () => ({ state: { getSnapshot: () => ({ draft: 'existing' }) }, setDraft, notify() {} }) }
  const requestDraftInitialization = vi.fn().mockReturnValueOnce('applied').mockReturnValueOnce('blocked')
  const modern = { ...legacy, requestDraftInitialization }
  expect(appendDraft(sessions, modern, 'main', 'answer')).toBe(true)
  expect(requestDraftInitialization).toHaveBeenCalledWith(binding, { prompt: 'answer', whenDraftExists: 'append' })
  expect(appendDraft(sessions, modern, 'main', 'answer')).toBe(false)
  expect(scope).not.toHaveBeenCalled()
  expect(setDraft).not.toHaveBeenCalled()
  requestDraftInitialization.mockReturnValueOnce('preserved')
  expect(appendDraft(sessions, modern, 'main', 'answer')).toBe(true)
  expect(setDraft).toHaveBeenCalledWith('existing\n\nanswer')
  setDraft.mockClear()
  expect(appendDraft(sessions, legacy, 'main', 'answer')).toBe(true)
  expect(setDraft).toHaveBeenCalledWith('existing\n\nanswer')
})

interface SelectionSlot {
  inject(): {
    plusStore: {
      getSnapshot(): { nativeSelection: boolean; dockAvailable: boolean; panel: { activeChildId: string | null; items: { childId: string }[] } }
    }
  }
  component(props: object): null | { props: { children: { props: { onClick(): void } }[] } }
}

function createClient(waitForSidebar = false) {
  const cleanups: (() => void)[] = []
  const selection = 'conversation.chat.selection-actions'
  const noop = () => {}
  const subscribe = () => noop
  const onSession = new Set<() => void>()
  let sessionId = 'main'
  const openTab = vi.fn()
  let command!: Parameters<PlusCommandUi['register']>[0]
  let provideCommands!: () => void
  let provideSidebar!: () => void
  let summarizeBring!: (text: string) => Promise<boolean>
  const requestDraftInitialization = vi.fn(() => 'applied')
  let actions!: SelectionSlot
  let onSelection!: () => () => void
  vi.stubGlobal('window', { setInterval: noop, clearInterval: noop })
  vi.stubGlobal('document', {
    querySelectorAll: () => [], body: { appendChild: noop },
    createElement: () => ({ setAttribute: noop, remove: noop }),
  })
  vi.spyOn(api, 'settingsGet').mockResolvedValue({ ok: true, value: {} })
  vi.spyOn(api, 'list').mockResolvedValue({ ok: true, value: { items: [] } })
  const services: Record<string, unknown> = {
    commandUi: { register: (item) => { command = item; return noop } } satisfies PlusCommandUi,
    sidebarRight: { openTab }, sidebarRightTabs: { register: subscribe },
  }
  const ctx = {
    get: (name: string) => services[name],
    inject(deps: string[], callback: (scope: object) => void) {
      if (deps.includes('commandUi')) provideCommands = () => { callback(ctx) }
      if (deps.includes('sidebarRight')) provideSidebar = () => { callback(ctx) }
    },
    effect: (factory: () => () => void) => { cleanups.push(factory()) },
    locale: { register: subscribe, getSnapshot: () => ({ active: 'zh' }), subscribe },
    uiSession: { pendingInteractions: { getSnapshot: () => new Map(), subscribe } },
    conversation: { input: { requestDraftInitialization } },
    sessions: { binding: () => ({ sessionId }), list: {
      getSnapshot: () => ({ current: sessionId }),
      subscribe(fn: () => void) { onSession.add(fn); return () => { onSession.delete(fn) } },
    } },
    slots: {
      inject(name: string, factory: () => () => void) {
        if (name === selection) { onSelection = factory; return noop }
        return factory()
      },
      register(options: { name: string; inject: SelectionSlot['inject'] }, component: SelectionSlot['component']) {
        if (options.name === selection) actions = { inject: options.inject, component }
        if (options.name === 'sidebar.right.pane.tab') {
          const props = options.inject() as unknown as { summarizeBring: typeof summarizeBring }
          summarizeBring = props.summarizeBring
        }
        return noop
      },
    },
  }
  apply(ctx as unknown as Context)
  if (!waitForSidebar) provideSidebar()
  const removeSelection = onSelection()
  const injected = actions.inject()
  const clearSelection = vi.fn()
  const dismiss = vi.fn()
  return {
    get command() { return command },
    get summarizeBring() { return summarizeBring },
    provideSidebar, requestDraftInitialization,
    provideCommands, openTab, clearSelection, dismiss, removeSelection,
    read: () => injected.plusStore.getSnapshot(),
    select: (id: string, text: string | null) => actions.component({
      ...injected, sessionId: id, readText: () => text, clearSelection, dismiss,
    })?.props.children,
    switchTo(id: string) { sessionId = id; for (const listener of onSession) listener() },
    dispose() { for (const cleanup of cleanups.reverse()) cleanup() },
  }
}

test('Quote actions are limited to the main session, consume fresh text and release the floating fallback on unload', async () => {
  const client = createClient()
  const start = vi.spyOn(api, 'start').mockResolvedValue({ ok: true, value: { childId: 'plus', provider: 'p', model: 'm' } })
  expect(client.read().nativeSelection).toBe(true)
  expect(client.select('official-child', 'unrelated')).toBeUndefined()
  client.select('main', null)![0]!.props.onClick()
  expect(start).not.toHaveBeenCalled()
  client.select('main', ' selected ')![0]!.props.onClick()
  expect(client.clearSelection).toHaveBeenCalledOnce()
  expect(client.dismiss).toHaveBeenCalledTimes(2)
  expect(start).toHaveBeenCalledWith(expect.objectContaining({
    parentSessionId: 'main', content: [{ type: 'text', text: 'selected' }],
  }))
  await Promise.resolve()
  expect(client.read().panel.activeChildId).toBe('plus')
  expect(client.openTab).toHaveBeenCalledWith('dsh-side-chat-plus', { revealIfOpened: true })
  const followup = vi.spyOn(api, 'followup').mockResolvedValue({ ok: true, value: { accepted: true } })
  const history = vi.spyOn(api, 'history').mockResolvedValue({ ok: true, value: { messages: [] } })
  client.select('main', 'next')![1]!.props.onClick()
  expect(followup).toHaveBeenCalledWith(expect.objectContaining({ childId: 'plus' }))
  await Promise.resolve()
  expect(history).toHaveBeenCalledWith({ childId: 'plus' })
  client.removeSelection()
  expect(client.read().nativeSelection).toBe(false)
  client.dispose()
})

test('a late sidebar takes over the open panel and a pending summary cannot write to another session', async () => {
  const client = createClient(true)
  client.provideCommands()
  client.command.ui.run({ sessionId: 'main' })
  expect(client.read().dockAvailable).toBe(false)
  expect(client.openTab).not.toHaveBeenCalled()
  client.provideSidebar()
  expect(client.read().dockAvailable).toBe(true)
  expect(client.openTab).toHaveBeenCalledOnce()
  vi.spyOn(api, 'summarize').mockResolvedValue({ ok: true, value: { summary: 'from main' } })
  expect(await client.summarizeBring('first reply')).toBe(true)
  expect(client.requestDraftInitialization).toHaveBeenCalledOnce()
  const pending = client.summarizeBring('second reply')
  client.switchTo('another')
  expect(await pending).toBe(false)
  expect(client.requestDraftInitialization).toHaveBeenCalledOnce()
  client.removeSelection()
  client.dispose()
})

test('/side-plus opens history without starting a chat and ignores late results after a session switch', async () => {
  const client = createClient()
  const start = vi.spyOn(api, 'start')
  expect(client.command).toBeUndefined()
  client.provideCommands()
  expect(client.command.name).toBe('side-plus')
  expect(client.command.available({ sessionId: 'official-child' })).toBe(false)
  client.command.ui.run({ sessionId: 'official-child' })
  expect(client.openTab).not.toHaveBeenCalled()
  vi.mocked(api.list).mockResolvedValueOnce({ ok: true, value: { items: [{ childId: 'prior', running: false }] } })
  client.command.ui.run({ sessionId: 'main' })
  await Promise.resolve()
  expect(client.read().panel.items[0]?.childId).toBe('prior')
  expect(client.openTab).toHaveBeenCalledOnce()
  expect(start).not.toHaveBeenCalled()
  start.mockResolvedValue({ ok: true, value: { childId: 'late', provider: 'p', model: 'm' } })
  client.select('main', 'question')![0]!.props.onClick()
  client.switchTo('another')
  await Promise.resolve()
  expect(client.read().panel.activeChildId).toBeNull()
  expect(client.read().panel.items).toEqual([])
  expect(client.openTab).toHaveBeenCalledOnce()
  client.removeSelection()
  client.dispose()
})
