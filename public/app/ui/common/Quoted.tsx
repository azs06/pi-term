/*
 * Words the app quotes rather than trusts, drawn from their Markdown (lib/markdown.ts quotedMarkdown): an agent's report
 * or message, a thought, a card's or a memory's text. Bold, lists, headings and code show as such, never as `**` and
 * `- `; raw HTML shows as written, an image as its alt text, and only a link to one of `hosts` is a link.
 */
import { type CSSProperties, type Ref, useLayoutEffect, useMemo, useRef } from "react";
import { quotedMarkdown } from "../../lib/markdown.ts";
import { useApp } from "../../store/hooks.ts";
import { enhanceCodeBlocks } from "../transcript/codeBlocks.ts";

const NO_HOSTS: readonly string[] = [];

export function Quoted({ text, hosts = NO_HOSTS, live = false, className = "body", style, ref, ...data }: { text: string; hosts?: readonly string[]; live?: boolean; className?: string; style?: CSSProperties; ref?: Ref<HTMLDivElement> } & { [key: `data-${string}`]: string | undefined }) {
	// The addresses from /whoami change how links are drawn: HTML from before them is drawn again.
	const appsUrl = useApp((s) => s.session.appsUrl);
	const formerUrls = useApp((s) => s.session.formerUrls);
	const html = useMemo(() => quotedMarkdown(text, hosts, { live }), [text, hosts, live, appsUrl, formerUrls]);
	const own = useRef<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		// While it streams, code gets its header but not its colours: the last block may still be growing.
		if (own.current) enhanceCodeBlocks(own.current, live ? [...own.current.childNodes] : []);
	}, [html, live]);
	return (
		<div
			{...data}
			className={`${className} quoted`}
			style={style}
			ref={(el) => {
				own.current = el;
				if (typeof ref === "function") ref(el);
				else if (ref) ref.current = el;
			}}
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	);
}
