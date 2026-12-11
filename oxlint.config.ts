import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [...cloudflare.ignorePatterns, "dist/**", "public/app/tokens.css"],
	rules: {
		// Listeners, callbacks and React handlers ignore what they return; the rest of the rule stays on
		"@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { arguments: false, attributes: false } }],
		// Spreading a string to its code points is what the code here means
		"@typescript-eslint/no-misused-spread": ["error", { allow: [{ from: "lib", name: "string" }] }],
		// A closure made before the one assignment may read it: `const` there would throw
		"prefer-const": ["error", { ignoreReadBeforeAssign: true }],

		// Effects here run on purpose for a subset of what they read; adding the rest would re-run them
		"react/exhaustive-deps": "off",
		// createElement types a required children prop as a prop, not as its third argument
		"react/no-children-prop": "off",
		// The CLI, the scripts, the runner and the Worker log on purpose
		"no-console": "off",
		// These patterns reject or replace control characters on purpose
		"no-control-regex": "off",

		// React Compiler rules: the app is not built with the compiler
		"react/globals": "off",
		"react/immutability": "off",
		"react/preserve-manual-memoization": "off",
		"react/purity": "off",
		"react/refs": "off",
		"react/set-state-in-effect": "off",

		// Style the codebase does not follow (one-line ifs, T[] and Array<T> alike, inline type imports)
		"@typescript-eslint/array-type": "off",
		"@typescript-eslint/no-import-type-side-effects": "off",
		"curly": "off",
		"import-x/no-namespace": "off",
		"import/consistent-type-specifier-style": "off",
		"no-empty": "off",
		"no-promise-executor-return": "off",
		"no-useless-escape": "off",
		"object-shorthand": "off",
		"react/no-unescaped-entities": "off",
		"typescript/consistent-type-imports": "off",
		"unicorn/catch-error-name": "off",
		"unicorn/consistent-function-scoping": "off",
		"unicorn/no-hex-escape": "off",
		"unicorn/no-useless-promise-resolve-reject": "off",
		"unicorn/no-useless-spread": "off",
		"unicorn/numeric-separators-style": "off",
		"unicorn/prefer-array-flat-map": "off",
		"unicorn/prefer-array-some": "off",
		"unicorn/prefer-at": "off",
		"unicorn/prefer-dom-node-append": "off",
		"unicorn/prefer-import-meta-properties": "off",
		"unicorn/prefer-number-properties": "off",
		"unicorn/prefer-set-has": "off",
		"unicorn/prefer-single-call": "off",
		"unicorn/prefer-string-raw": "off",
		"unicorn/prefer-string-replace-all": "off",
		"unicorn/prefer-structured-clone": "off",
		"unicorn/prefer-top-level-await": "off",

		// Not adopted yet (type safety and the quality rules): each to be enabled with its fixes in a later change
		"@nkzw/no-instanceof": "off",
		"@nkzw/require-use-effect-arguments": "off",
		"@typescript-eslint/no-empty-object-type": "off",
		"oxc/no-accumulating-spread": "off",
		"quality/no-array-filter-map": "off",
		"quality/no-chained-type-assertions": "off",
		"quality/no-conditional-empty-object-spread": "off",
		"quality/no-known-value-widening": "off",
		"quality/no-object-parameters": "off",
		"quality/no-reflect-get": "off",
		"quality/no-unknown-returns": "off",
		"quality/no-unsafe-dictionary-type": "off",
		"typescript/no-explicit-any": "off",
		"typescript/no-non-null-assertion": "off",
		"typescript/no-unnecessary-type-assertion": "off",
		"typescript/no-unsafe-argument": "off",
		"typescript/no-unsafe-assignment": "off",
		"typescript/no-unsafe-call": "off",
		"typescript/no-unsafe-member-access": "off",
		"typescript/no-unsafe-return": "off",
		"typescript/no-unsafe-type-assertion": "off",
		"typescript/use-unknown-in-catch-callback-variable": "off",
	},
	overrides: [
		{
			// Only the web app is React: elsewhere a use* name is not a hook
			files: ["src/**", "runner/**", "cli/**", "evals/**", "scripts/**", "test/**"],
			rules: {
				"react/rules-of-hooks": "off",
			},
		},
		{
			files: ["test/node/app-*.test.ts"],
			rules: {
				"react/rules-of-hooks": "error",
			},
		},
		{
			// runner/*.ts is hashed into the cloud image: fix these with the next runner change and its `npm run image`
			files: ["runner/notes.ts", "runner/platform.ts"],
			rules: {
				"no-unused-vars": "off",
				"@typescript-eslint/no-misused-spread": "off",
			},
		},
	],
});
