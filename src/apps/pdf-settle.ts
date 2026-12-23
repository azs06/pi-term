/** What a render (pdf.ts) runs in the app's page before printing it. No imports: its test runs it in a browser-like DOM. */

/** Set on <html> once the script is done, and waited for. */
export const READY = "data-piterm-pdf-ready";

/**
 * The script for one render: `preview` is the render's own link (`…/preview/<name>/<token>/`), `own` the app's private
 * address (`…/<name>/`). It runs in the page after it has loaded. A page that answered with an error is never marked
 * ready, so it isn't printed. Otherwise every <details> is opened (its `name` dropped first, or opening one of a group
 * would close the rest), lazy pictures asked for, then, after what that drew, fonts and pictures waited for (8 s at most).
 *
 * Last, the render's link is kept out of the PDF: Chrome writes a link's address in full, and titles an untitled page
 * with its address. Links into the app, and those carrying its address (a share link), are pointed at `own`; one that
 * still holds the token loses its address. It is done again as printing starts, for what the app has drawn since.
 *
 * The page's own names must not stop it: a script of the app's may have its own `URL` or `performance`, and an element
 * named `title` or `images` hides the document's. So the window's are taken by name, and each step may fail alone.
 */
export const settleScript = (preview: string, own: string) => `(async () => {
	const { Promise, setTimeout, performance, getComputedStyle, encodeURIComponent, addEventListener } = window;
	if (!/^https?:$/.test(location.protocol)) return;
	const attempt = (step) => {
		try {
			step();
		} catch {}
	};
	let status;
	attempt(() => (status = performance.getEntriesByType("navigation")[0]?.responseStatus));
	if (status >= 400) return;
	const preview = ${JSON.stringify(preview)};
	const own = ${JSON.stringify(own)};
	const [name, token] = preview.split("/").slice(-3);
	// The document, and what hides from its querySelectorAll: open shadow trees, and frames of this origin.
	const roots = () => {
		const found = [document];
		for (let i = 0; i < found.length; i++) {
			attempt(() => {
				for (const element of found[i].querySelectorAll("*")) {
					if (element.shadowRoot) found.push(element.shadowRoot);
					if (element.contentDocument) found.push(element.contentDocument);
				}
			});
		}
		return found;
	};
	const each = (selector, step) => {
		for (const root of roots()) attempt(() => root.querySelectorAll(selector).forEach((element) => attempt(() => step(element))));
	};
	const open = () => {
		each("details", (details) => {
			details.removeAttribute("name");
			details.open = true;
		});
		each("img", (img) => (img.loading = "eager"));
	};
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	open();
	await wait(500);
	open();
	try {
		const waits = [];
		attempt(() => waits.push(document.fonts.ready));
		each("img", (img) => waits.push(img.decode().catch(() => {})));
		await Promise.race([Promise.all(waits), wait(8000)]);
	} catch {}
	const forms = [
		[preview, own],
		[preview.slice(0, -1), own.slice(0, -1)],
	].flatMap(([from, to]) => [
		[from, to],
		[encodeURIComponent(from), encodeURIComponent(to)],
	]);
	const clean = () => {
		each("a, area", (link) => {
			for (const attribute of ["href", "xlink:href"]) {
				const value = link.getAttribute(attribute);
				// A link to a place on this page stays one inside the PDF.
				if (value === null || value.startsWith("#")) continue;
				// Resolved as the browser would, without the page's \`URL\`.
				const probe = link.ownerDocument.createElement("a");
				probe.setAttribute("href", value);
				const url = probe.href;
				const to = forms.reduce((text, [from, into]) => text.split(from).join(into), url);
				if (to.includes(token)) link.removeAttribute(attribute);
				else if (to !== url) link.setAttribute(attribute, to);
			}
		});
		// Not document.title: an element named "title" hides it.
		attempt(() => {
			let title = [...document.querySelectorAll("title")].find((element) => element.namespaceURI === "http://www.w3.org/1999/xhtml");
			if (!title) title = document.head.appendChild(document.createElement("title"));
			const words = title.textContent.trim();
			if (!words || words.includes(token)) title.textContent = name;
		});
	};
	clean();
	attempt(() => addEventListener("beforeprint", clean));
	attempt(() => {
		const paint = [document.documentElement, document.body].map((element) => element && getComputedStyle(element).backgroundColor).find((color) => color && color !== "rgba(0, 0, 0, 0)" && color !== "transparent");
		if (paint) document.head.append(Object.assign(document.createElement("style"), { textContent: "@page { background: " + paint + " }" }));
	});
	document.documentElement.setAttribute("${READY}", "");
})();`;
