/** What a render (pdf.ts) runs in the app's page before printing it. No imports: its test runs it in a browser-like DOM. */

/** Set on <html> once SETTLE is done, and waited for. */
export const READY = "data-piterm-pdf-ready";

/**
 * Run in the page after it has loaded. A page that answered with an error is never marked ready, so it isn't printed.
 * Otherwise every <details> is opened (its `name` dropped first, or opening one of a group would
 * close the rest), lazy pictures asked for, then, after what that drew, fonts and pictures waited for (8 s at most).
 * Last, what would carry the render's link into the PDF: links into the app are pointed at its private address (Chrome
 * writes them in full), and a page without a title is given the app's name (else Chrome titles the PDF with the address).
 */
export const SETTLE = `(async () => {
	if (!/^https?:$/.test(location.protocol) || performance.getEntriesByType("navigation")[0]?.responseStatus >= 400) return;
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const open = () => {
		for (const details of document.querySelectorAll("details")) {
			details.removeAttribute("name");
			details.open = true;
		}
		for (const img of document.images) img.loading = "eager";
	};
	open();
	await wait(500);
	open();
	await Promise.race([Promise.all([document.fonts.ready, ...[...document.images].map((img) => img.decode().catch(() => {}))]), wait(8000)]);
	const preview = /^(.*?)\\/preview\\/([^/]+)\\/[0-9a-f]{32}\\//.exec(location.href);
	if (preview) {
		const [from, origin, name] = preview;
		if (!document.title.trim()) document.title = name;
		for (const link of document.querySelectorAll("a, area")) {
			for (const attribute of ["href", "xlink:href"]) {
				const value = link.getAttribute(attribute);
				// A link to a place on this page stays one inside the PDF.
				if (value === null || value.startsWith("#")) continue;
				const url = URL.parse(value, document.baseURI)?.href;
				if (url?.startsWith(from)) link.setAttribute(attribute, origin + "/" + name + "/" + url.slice(from.length));
			}
		}
	}
	const paint = [document.documentElement, document.body].map((el) => el && getComputedStyle(el).backgroundColor).find((color) => color && color !== "rgba(0, 0, 0, 0)" && color !== "transparent");
	if (paint) document.head.append(Object.assign(document.createElement("style"), { textContent: "@page { background: " + paint + " }" }));
	document.documentElement.setAttribute("${READY}", "");
})();`;
