/**
 * For install.sh: grants folders to the agent (`applyGrants`, runner/grant.ts).
 *
 *   node runner/grant-cli.ts <access.jsonc> <read|read-write> <path> [<read|read-write> <path> ...]
 */
import { applyGrants, type GrantSpec } from "./grant.ts";

const [accessFile, ...rest] = process.argv.slice(2);
if (!accessFile || rest.length === 0 || rest.length % 2 !== 0) {
	console.error("usage: node runner/grant-cli.ts <access.jsonc> <read|read-write> <path> [...]");
	process.exit(2);
}
const grants: GrantSpec[] = [];
for (let i = 0; i < rest.length; i += 2) {
	const access = rest[i];
	const path = rest[i + 1]!;
	if (access !== "read" && access !== "read-write") {
		console.error(`invalid access mode "${access}" (expected "read" or "read-write")`);
		process.exit(2);
	}
	grants.push({ path, access });
}
try {
	const { added, updated, warnings } = applyGrants(accessFile, grants);
	for (const warning of warnings) console.error(warning);
	for (const g of added) console.log(`granted ${g.path} (${g.access}) in ${accessFile}`);
	for (const g of updated) console.log(`updated ${g.path} to ${g.access} in ${accessFile}`);
	if (added.length === 0 && updated.length === 0) console.log(`already granted in ${accessFile}`);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(2);
}
