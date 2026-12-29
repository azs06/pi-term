import { createInterface } from "node:readline";

/** What stops pt, with its exit code then. */
export const SIGNALS = new Map([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const);

/** Ask in the terminal. Ctrl-C, the end of the input or a closed terminal is no answer; `stopped` hears of a Ctrl-C, which is no signal here. */
export function askHere(question: string, stopped?: () => void): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const close = () => rl.close();
	return new Promise<string>((resolve) => {
		rl.once("SIGINT", () => {
			stopped?.();
			rl.close();
		});
		rl.once("close", () => resolve(""));
		// Linux: a terminal that closed can't be set back.
		rl.on("error", () => resolve(""));
		for (const signal of SIGNALS.keys()) process.once(signal, close);
		rl.question(question, resolve);
	}).finally(() => {
		rl.close();
		// Left there, they would swallow the first Ctrl-C after the question.
		for (const signal of SIGNALS.keys()) process.off(signal, close);
	});
}

export const saidYes = (answer: string) => /^y(es)?$/i.test(answer.trim());
