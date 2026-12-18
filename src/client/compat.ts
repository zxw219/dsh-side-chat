import type { SideConversationService, SidePendingInteraction, SideSessionsService, SideUiSessionService } from '../context-types.ts'

/** Read and subscribe to the same feed. Cordis may reject access to absent properties. */
export function pendingSource(ui: SideUiSessionService) {
  const direct = 'pendingInteractions' in ui ? ui.pendingInteractions : undefined
  const legacy = !direct && 'sessionStatus' in ui ? ui.sessionStatus : undefined
  return {
    read(sessionId: string): SidePendingInteraction | undefined {
      if (direct) return direct.getSnapshot().get(sessionId)
      return legacy?.getSnapshot().get(sessionId)?.pendingInteraction
    },
    subscribe(listener: () => void): () => void {
      return (direct ?? legacy)?.subscribe(listener) ?? (() => {})
    },
  }
}

/** The modern composer can append without flattening embedded quotes or replacing a blocked draft. */
export function appendDraft(
  sessions: SideSessionsService & { binding?(id: string): unknown },
  input: SideConversationService['input'] & {
    requestDraftInitialization?(binding: unknown, options: { prompt: string; whenDraftExists: 'append' }): string
  },
  sessionId: string,
  prompt: string,
): boolean {
  if ('requestDraftInitialization' in input && input.requestDraftInitialization && 'binding' in sessions && sessions.binding) {
    const binding = sessions.binding(sessionId)
    if (!binding) return false
    const result = input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' })
    // 0.2.1 has the method but ignores whenDraftExists. It reports
    // "preserved" for an existing draft. Never bypass a submission lock.
    if (result !== 'preserved') return result === 'applied'
  }
  const scope = sessions.scope(sessionId)
  if (!scope) return false
  const composer = input.for(scope)
  const { draft } = composer.state.getSnapshot()
  composer.setDraft(draft === '' ? prompt : `${draft}\n\n${prompt}`)
  return true
}

/** Optional slash-command service. Keep /side and the official resource provider untouched. */
export interface PlusCommandUi {
  register(contribution: {
    name: string
    label(): string
    description(): string
    available(session: { sessionId: string }): boolean
    ui: { kind: 'action'; run(session: { sessionId: string }): void }
  }): () => void
}
