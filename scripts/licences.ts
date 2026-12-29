/**
 * The licences of the npm packages in a release: nearly all ask that their text goes along with the code. Which
 * packages those are is what esbuild says it took code from. Code that a package itself copied in shows only in the
 * licence files that package has, at its top or beside the copied code. The release holds nothing of bubblewrap's or pasta's: pt downloads those.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Metafile } from "esbuild";

/** Licences, by SPDX name, that let anyone pass the code on in a program like this one, given their text. */
const ALLOWED = new Set(["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BlueOak-1.0.0", "CC0-1.0", "ISC", "MIT", "MIT-0", "Unlicense"]);

/**
 * Packages published without their licence's text, by name, with the licence they say they have: the text, from their own
 * repository, is in scripts/licences/<file>.txt. Checked again when one says another licence.
 */
const TEXTS: Record<string, readonly [licence: string, file: string]> = {
	...Object.fromEntries(["chord", "pi-agent-core", "pi-ai", "pi-codemode", "pi-coding-agent", "pi-durable", "pi-mcp", "pi-schema", "pi-telemetry", "pi-tui"].map((name) => [`@earendil-works/${name}`, ["MIT", "pi"]])),
	...Object.fromEntries(["credential-provider-http", "credential-provider-login", "nested-clients"].map((name) => [`@aws-sdk/${name}`, ["Apache-2.0", "aws-sdk"]])),
	"data-uri-to-buffer": ["MIT", "data-uri-to-buffer"],
	"proxy-agent-negotiate": ["MIT", "proxy-agent-negotiate"],
	standardwebhooks: ["MIT", "standardwebhooks"],
};

/** Whether an SPDX expression can be met by allowed licences alone. Brackets inside brackets are not read, and refused. */
export function allowed(expression: string): boolean {
	const all = (part: string) => part.split(" AND ").every((name) => ALLOWED.has(name.trim()));
	const flat = expression.replace(/\(([^()]*)\)/g, (_, inner: string) => (inner.split(" OR ").some(all) ? "MIT" : "none"));
	return flat.split(" OR ").some(all);
}

/** One text with every bundled package's licence, in name order. Throws for one with no text, or whose licence isn't allowed. */
export function licences(metafile: Metafile, root: string): string {
	/** Each package's folder, with the folders in it that code was taken from and those on the way there. */
	const folders = new Map<string, Set<string>>();
	for (const output of Object.values(metafile.outputs)) {
		for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
			const folder = /^.*node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(input)?.[0];
			if (folder === undefined || bytesInOutput === 0) continue;
			const inside = folders.get(folder) ?? new Set([folder]);
			folders.set(folder, inside);
			for (let at = dirname(input); at !== folder; at = dirname(at)) inside.add(at);
		}
	}
	const problems: string[] = [];
	const texts = new Map<string, string>();
	for (const [folder, inside] of folders) {
		const { name, version, license } = JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8")) as { name: string; version: string; license?: unknown };
		const title = `${name} ${version}`;
		if (typeof license !== "string" || !allowed(license)) {
			problems.push(`${title}: licence ${JSON.stringify(license) ?? "not given"} is not one scripts/licences.ts allows`);
			continue;
		}
		const found = [...inside].flatMap((each) =>
			readdirSync(join(root, each), { withFileTypes: true })
				.filter((entry) => entry.isFile() && /^(licen[cs]e|copying|notice)\b(?!.*\.[cm]?[jt]s$)/i.test(entry.name))
				.map((entry) => join(root, each, entry.name)),
		);
		// A NOTICE alone is no licence, nor is one for a part of the package.
		if (!found.some((file) => dirname(file) === join(root, folder) && !/notice[^/]*$/i.test(file))) {
			const [licence, file] = TEXTS[name] ?? [];
			if (licence !== license) {
				problems.push(`${title}: no licence text found (${license}); add it to scripts/licences.ts`);
				continue;
			}
			found.unshift(join(import.meta.dirname, "licences", `${file}.txt`));
		}
		// The same version twice in node_modules is one entry.
		texts.set(title, [`${title} (${license})`, ...found.sort().map((file) => readFileSync(file, "utf8").trim())].join("\n\n"));
	}
	if (problems.length > 0) throw new Error(`the release can't be built with these licences:\n${problems.sort().join("\n")}`);
	return [...texts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, text]) => section(text)).join("");
}

export const section = (text: string) => `${"=".repeat(80)}\n${text.trim()}\n\n`;
