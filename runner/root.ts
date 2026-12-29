/**
 * Where the runner's own code is, in either form it runs in: a checkout, whose TypeScript node runs as it is, or a
 * bundle (a release's, or the cloud image's), whose files all sit in one folder (docs/pt-cli/phase-1.md). Every path to
 * that code comes from here: `import.meta.dirname` elsewhere would name another folder once bundled.
 */
import { join, resolve } from "node:path";

const here = import.meta.dirname;
const bundled = !import.meta.filename.endsWith(".ts");

/** The checkout's folder, or the bundle's. */
export const CODE_ROOT = bundled ? here : resolve(here, "..");

/** The checkout the runner runs from, which grants keep read-only (runner/grant.ts); a bundle has none. */
export const CHECKOUT = bundled ? undefined : CODE_ROOT;

/** The program the file helper runs (runner/confined-files.ts). */
export const FILE_HELPER = join(here, bundled ? "file-helper.js" : "file-helper.ts");

/** What the file helper's sandbox must let it read to load: its code and its packages. */
export const CODE_READS: readonly string[] = bundled ? [CODE_ROOT] : ["runner", "src", "node_modules", "package.json"].map((part) => join(CODE_ROOT, part));

/** pi-term's pinned bubblewrap and pasta (runner/sandbox-tools.ts). */
export const SANDBOX_TOOLS_MANIFEST = join(here, "sandbox-tools.json");

/** What sets the Linux sandbox up, for messages that say so. */
export const SANDBOX_SETUP = bundled ? "pt runtime sandbox" : "runner/install.sh";
export const sandboxChoice = (choice: string) => (bundled ? `${SANDBOX_SETUP} ${choice}` : `${SANDBOX_SETUP} --sandbox-tools=${choice}`);
