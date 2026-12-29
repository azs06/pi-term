/** Where a release is published. No Node APIs: the web app shows it too (public/app/ui/settings/pairing.ts). */

export const releaseTag = (version: string) => `pt-v${version}`;
/** Always the version's own page: "latest" is another kind of release's (docs/releases.md). */
export const releaseUrl = (repo: string, version: string) => `https://github.com/${repo}/releases/download/${releaseTag(version)}`;
/** What installs it on a machine without pt (scripts/install.sh). */
export const installCommand = (repo: string, version: string) => `curl -fsSL ${releaseUrl(repo, version)}/install.sh | sh`;
