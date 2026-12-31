/* The words for a runner's folders and for where a coding session works on it (docs/folder-access.md). */
import type { ChatMachine, Runner } from "../../store/types.ts";

export type RunnerFolder = NonNullable<Runner["folders"]>[number];

const trim = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
const within = (path: string, parent: string) => path !== parent && path.startsWith(parent === "/" ? "/" : `${parent}/`);

/** The notes' folder, which a runner always has. */
export const isWorkspace = (folder: RunnerFolder): boolean => trim(folder.path) === "~/workspace";

/** What a folder is for, in a word or two. A runner not updated says no `use`: its two own folders are known by path. */
export function folderUse(folder: RunnerFolder): string {
	if (folder.use === "notes" || isWorkspace(folder)) return "Notes";
	if (folder.access === "read") return "Read";
	if (folder.use === "copies" || trim(folder.path) === "~/pi-term-sessions") return "Task copies";
	if (folder.projects) return `${folder.projects} ${folder.projects === 1 ? "project" : "projects"}`;
	return "Read and write";
}

/** Why a folder can't be closed from here now, in words; undefined when it can. */
export function closeBlock(runner: Runner, name: string, folder: RunnerFolder): string | undefined {
	if (!runner.online) return runner.needsUpdate ? `${name} needs an update` : `${name} is asleep`;
	// Closing a read-only folder inside an open one would open it: the server refuses too.
	const parent = folder.access === "read" && runner.folders?.find((other) => other.access === "read-write" && within(trim(folder.path), trim(other.path)));
	return parent ? `Read only inside ${parent.path}: change it on the device` : undefined;
}

export type Checkout = NonNullable<ChatMachine["checkout"]>;

const COPY_WHY: Record<NonNullable<Checkout["why"]>, string> = {
	dirty: "your folder has uncommitted changes",
	busy: "another task is in your folder",
	chosen: "set on the project",
	outdated: "the machine needs an update",
	many: "too many repos on the machine to protect them",
	planted: "a repo in your folder could run programs on your machine",
	unguarded: "the machine can't protect your repos",
	// It was closed or removed, or the user went on in it on another branch.
	moved: "it had to leave your folder",
};

/** Why a clone is only copied from, in words. */
export const whyWords = (why: NonNullable<Checkout["why"]>): string | undefined => COPY_WHY[why];

/** "A copy", with why when there is a reason. A reason this app doesn't know is left out. */
export function copyWords(why?: Checkout["why"]): string {
	const said = why && COPY_WHY[why];
	return said ? `A copy (${said})` : "A copy";
}

/**
 * Where a session's checkout is, while its tools run on the runner that has it: the sandbox has only copies, so there it
 * says nothing. `short` leaves the reason out.
 */
export function checkoutWords(machine: ChatMachine | null | undefined, short = false): string | undefined {
	const checkout = machine?.checkout;
	if (!checkout || machine.machine === "cloud" || machine.machine !== machine.work) return undefined;
	return checkout.own ? checkout.dir : copyWords(short ? undefined : checkout.why);
}
