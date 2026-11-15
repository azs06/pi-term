/**
 * The web app's own files, as the Worker serves them from its assets: the page (index.html) with a
 * Content-Security-Policy, and the bundle's content-hashed files cached for good.
 *
 * The policy is the second line behind the sanitizer (public/app/lib/sanitize.ts): a reply's HTML that got past it still
 * can't run a script, frame the app or post a form elsewhere. What the app needs and nothing more:
 * - scripts only from the bundle, `/app/` (its entry and chunks; the build writes nothing script-like elsewhere), plus
 *   the page's one inline script by its hash (SHELL_SCRIPT_HASHES). Not all of 'self': `/file?path=…` and `/files/…`
 *   serve what the agent wrote from this same origin. The service worker (/sw.js) is worker-src's;
 * - styles from here, inline (React's and the diff view's shadow roots), and Google Fonts' stylesheet, whose font files
 *   come from fonts.gstatic.com;
 * - images and media from anywhere over HTTPS, as a reply embeds them (`![chart](https://…)`, a clip `enhance` plays),
 *   and data: and blob: (attachments, project files opened in the viewer);
 * - requests and the socket (/client) to this origin; blob: too, which the viewer reads a project's text file from;
 * - frames of this origin and blob:, the viewer's PDFs (`/files/…`, a project file);
 * - no plugins, no <base>, forms only to here, and no page may frame the app.
 */

/**
 * The sha256 of each inline script in public/index.html, as CSP names them. scripts/build.ts refuses a page with an
 * inline script that isn't listed here, so a changed script fails the build, not the page.
 */
export const SHELL_SCRIPT_HASHES = ["sha256-nK4Ssxt+r1pbb9ZUJgZuvjrxJOsFQSylZnHR4nczzhs="];

/** The page's policy at `url`: the socket is named by its own scheme, since Safari before 15.4 didn't count ws(s): as 'self'. */
export function shellPolicy(url: URL): string {
	const socket = `${url.protocol === "http:" ? "ws:" : "wss:"}//${url.host}`;
	return [
		"default-src 'self'",
		`script-src ${url.origin}/app/ ${SHELL_SCRIPT_HASHES.map((hash) => `'${hash}'`).join(" ")}`,
		"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
		"font-src 'self' https://fonts.gstatic.com",
		"img-src 'self' data: blob: https:",
		"media-src 'self' data: blob: https:",
		`connect-src 'self' ${socket} blob:`,
		"frame-src 'self' blob:",
		"worker-src 'self'",
		"manifest-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; ");
}

/** A file esbuild named by its content's hash (scripts/build.ts: `app/main-<hash>.js`, `app/chunks/<name>-<hash>.js`, their maps, the stylesheet). */
const HASHED = /^\/app\/(?:chunks\/)?[^/]+-[A-Z0-9]{8}\.(?:js|css)(?:\.map)?$/;

/** An asset response as the browser gets it: the page with its policy, a hashed file cacheable for a year. */
export function shellResponse(response: Response, url: URL): Response {
	const page = (response.headers.get("content-type") ?? "").startsWith("text/html");
	const hashed = response.status === 200 && HASHED.test(url.pathname);
	if (!page && !hashed) return response;
	const served = new Response(response.body, response);
	if (page) served.headers.set("content-security-policy", shellPolicy(url));
	if (hashed) served.headers.set("cache-control", "public, max-age=31536000, immutable");
	return served;
}
