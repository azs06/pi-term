/**
 * Who an email goes to, shared by the send_email tool and the approval check (src/approvals/), so both agree on who
 * "the user" is: the owner address, learned from Cloudflare Access (or the EMAIL_OWNER var). The agent may write "me"
 * for it without knowing the address.
 */

/** What the agent writes for the user's own address. */
export const ME = "me";
/** Where the AgentDO keeps the address the user signed in to Access with. */
export const OWNER_EMAIL_KEY = "owner-email";

/**
 * A bare address and nothing else: no display name, angle brackets, quotes, spaces or line breaks, so a recipient can't
 * smuggle in another header or address.
 */
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function validAddress(address: string): boolean {
	return address.length <= 254 && ADDRESS.test(address);
}

/** The user's address: the one Access gave, else the configured fallback; lowercased, or undefined when neither is set. */
export function ownerAddress(stored: string | undefined, fallback: string | undefined): string | undefined {
	const address = (stored ?? fallback)?.trim().toLowerCase();
	return address ? address : undefined;
}

/** A tool call's To or Cc list, lowercased, with "me" read as the owner (left as "me" when the owner is unknown). */
export function addressList(value: unknown, owner: string | undefined): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string").map((item) => {
		const address = item.trim().toLowerCase();
		return address === ME && owner !== undefined ? owner : address;
	});
}

/** Whether every address is the owner's: such an email needs no approval, and gets no Reply-To. */
export function onlyOwner(addresses: readonly string[], owner: string | undefined): boolean {
	return owner !== undefined && addresses.length > 0 && addresses.every((address) => address === owner);
}
