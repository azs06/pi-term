/*
 * The composer's text field, for code outside the composer that puts the caret there (New chat, a temporary chat, a
 * reply quoted). The composer region sets `composerInput.current`; a DOM ref, so not in the store.
 */
export const composerInput: { current: HTMLTextAreaElement | null } = { current: null };

export function focusComposer(): void {
	composerInput.current?.focus();
}
