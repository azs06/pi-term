// Set by the composer region; a DOM ref, so not in the store
export const composerInput: { current: HTMLTextAreaElement | null } = { current: null };

export function focusComposer(): void {
	composerInput.current?.focus();
}
