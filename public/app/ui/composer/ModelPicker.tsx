import { type ChangeEvent, type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { answerPath, loginTitle, pickerChoices, pickerSignature, viaWords } from "../../state.js";
import type { Runner } from "../../store/types.ts";
import { app, patch } from "../../store/app.ts";
import { send } from "../../store/connection.ts";
import { useApp, useConnected, useConv, useShallow } from "../../store/hooks.ts";
import { useSettledSession } from "../projects/Bar.tsx";

type Choice = ReturnType<typeof pickerChoices>[number];
type Path = ReturnType<typeof answerPath>;
type Option = { value: string; text: string; title: string };

/**
 * Each option's words and tooltip: who answers it now (the Mac, or with several machines the one that relays it for
 * this chat, the server's `relay`; or who stands in while none can).
 */
function options(choices: Choice[], current: string, path: Path, relay: Readonly<Record<string, string | null>> | undefined, runners: Runner[]): Option[] {
	return choices.map((choice) => {
		const standIns = choice.fallbacks?.length ? choice.fallbacks.join(", then ") : "another model";
		if (choice.value === current && path.kind === "fallback") {
			// Short, for a phone's top bar; who stands in is in the title and on the answers.
			return {
				value: choice.value,
				text: `${choice.label} · ${path.state}`,
				title: `${choice.value}: ${path.why}, so ${path.standIn ?? "a fallback"} answers ${path.until ?? "until it can run there"}${path.reason ? ` (${path.said === "Your machine" ? "your machine" : "the Mac"} said: ${path.reason})` : ""}`,
			};
		}
		const by = choice.value === current && path.kind === "mac" ? path.machine : relay?.[choice.value];
		return {
			value: choice.value,
			text: choice.viaMac ? `${choice.label} · ${viaWords(by, runners)}` : choice.label,
			title: choice.viaMac ? `${choice.value}: ${loginTitle(by, runners, standIns)}` : choice.value,
		};
	});
}

let canvas: HTMLCanvasElement | undefined;
/** A computed font-stretch as the canvas names it (it takes keywords only). */
const STRETCHES: Record<string, CanvasFontStretch> = { "62.5%": "extra-condensed", "75%": "condensed", "87.5%": "semi-condensed", "100%": "normal", "112.5%": "semi-expanded" };

/**
 * A select is as wide as its longest option: sized to the chosen one instead, so the chevron sits just after its name.
 * Reads the current computed font and padding each time so breakpoint and font-load changes never leave a stale,
 * truncated width behind.
 */
export function fitModel(select: HTMLSelectElement | null): void {
	if (!select) return;
	const computed = getComputedStyle(select);
	const padding =
		(parseFloat(computed.paddingLeft) || 0) +
		(parseFloat(computed.paddingRight) || 0) +
		(parseFloat(computed.borderLeftWidth) || 0) +
		(parseFloat(computed.borderRightWidth) || 0);
	const context = (canvas ??= document.createElement("canvas")).getContext("2d");
	if (!context) return;
	context.font = `${computed.fontWeight} ${computed.fontSize} ${computed.fontFamily}`;
	// The model's name is in the narrowed mono (style.css): measured as narrow as it is drawn.
	context.fontStretch = STRETCHES[computed.fontStretch] ?? "normal";
	const text = select.selectedOptions[0]?.textContent ?? "";
	select.style.width = `${Math.ceil(context.measureText(text).width + padding) + 8}px`;
}

/**
 * A model select fitted (fitModel) as it is first drawn, and again as the page's fonts arrive and the window resizes.
 * The page's font (Geist) arrives after the first measure, and the page's fonts load without holding up the first
 * paint, so they may not even have started when `ready` settles: each font that finishes loading fits it again
 * (app.js fitted on every render, which caught that by chance).
 */
export function useFitModel(ref: RefObject<HTMLSelectElement | null>): void {
	useEffect(() => {
		fitModel(ref.current);
		let live = true;
		const refit = () => live && fitModel(ref.current);
		void document.fonts?.ready.then(refit);
		document.fonts?.addEventListener("loadingdone", refit);
		window.addEventListener("resize", refit);
		return () => {
			live = false;
			document.fonts?.removeEventListener("loadingdone", refit);
			window.removeEventListener("resize", refit);
		};
	}, [ref]);
}

/**
 * #model-wrap: the model picker in the composer's tool row, shown while connected, but not on a coding session whose PR is
 * merged or closed. A pick asks the server to answer on that model.
 */
export function ModelPicker() {
	const { agent, choices: offered, runners, machine } = useConv(useShallow((c) => ({ agent: c.agent, choices: c.choices, runners: c.runners, machine: c.machine })));
	const connected = useConnected();
	const reset = useApp((s) => s.session.pickerReset);
	const settled = useSettledSession().status !== "";
	const ref = useRef<HTMLSelectElement>(null);

	const model = agent?.model as { provider: string; modelId: string } | undefined;
	const current = model ? `${model.provider}/${model.modelId}` : "";
	// The server's short list, without models whose sign-in on the Mac is broken; the current model stays selectable
	// even when it isn't on it, or is one of those. Who answers the chosen model now: through the Mac, or a fallback
	// while it can't (it changes as the Mac comes and goes).
	const { list, path, signature } = useMemo(() => {
		const choices = pickerChoices(offered, current);
		const path = answerPath({ agent, choices: offered, runners, machine });
		return { list: options(choices, current, path, machine?.relay, runners), path, signature: pickerSignature(choices, current, path, machine?.relay) };
	}, [offered, current, agent, runners, machine]);

	// Drawn again (a changed list, model or path, or a model the server refused): the select shows the chat's own model,
	// and a pick not yet taken up is dropped. Set here, not as `value`, so a chat with no model yet shows none picked
	// (React would pick the first option).
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		el.value = current;
		if (app.getState().composer.picked !== undefined) patch("composer", { picked: undefined });
		fitModel(el);
	}, [signature, reset]);
	useFitModel(ref);

	const onChange = (event: ChangeEvent<HTMLSelectElement>) => {
		const value = event.currentTarget.value;
		fitModel(event.currentTarget);
		patch("composer", { picked: value });
		const [provider, ...rest] = value.split("/");
		send({ type: "configure", model: { provider, modelId: rest.join("/") } });
	};

	return (
		<label className="model" id="model-wrap" hidden={!connected || settled} data-path={path.kind} title={list.find((option) => option.value === current)?.title ?? ""}>
			<span className="visually-hidden">Model</span>
			<select id="model" aria-label="Model" ref={ref} onChange={onChange}>
				{list.map((option) => (
					<option key={option.value} value={option.value} title={option.title}>
						{option.text}
					</option>
				))}
			</select>
		</label>
	);
}
