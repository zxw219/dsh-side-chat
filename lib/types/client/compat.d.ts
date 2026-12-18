import type { SideConversationService, SidePendingInteraction, SideSessionsService, SideUiSessionService } from '../context-types.ts';
/** Read and subscribe to the same feed. Cordis may reject access to absent properties. */
export declare function pendingSource(ui: SideUiSessionService): {
    read(sessionId: string): SidePendingInteraction | undefined;
    subscribe(listener: () => void): () => void;
};
/** The modern composer can append without flattening embedded quotes or replacing a blocked draft. */
export declare function appendDraft(sessions: SideSessionsService & {
    binding?(id: string): unknown;
}, input: SideConversationService['input'] & {
    requestDraftInitialization?(binding: unknown, options: {
        prompt: string;
        whenDraftExists: 'append';
    }): string;
}, sessionId: string, prompt: string): boolean;
/** Optional slash-command service. Keep /side and the official resource provider untouched. */
export interface PlusCommandUi {
    register(contribution: {
        name: string;
        label(): string;
        description(): string;
        available(session: {
            sessionId: string;
        }): boolean;
        ui: {
            kind: 'action';
            run(session: {
                sessionId: string;
            }): void;
        };
    }): () => void;
}
