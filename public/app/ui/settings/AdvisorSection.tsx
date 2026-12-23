import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "../../lib/toast.ts";
import { viaWords } from "../../state.js";
import { api, qk, queryClient } from "../../store/queries.ts";
import { type AdvisorModelAnswer, type AdvisorModelRef, advisorModelQuery } from "./types.ts";
import { BRAIN_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";

export const modelKey = (ref: AdvisorModelRef | null): string => (ref ? `${ref.provider}/${ref.modelId}` : "");

export type SelectOption = { value: string; label: string; title?: string };

/** Dropdown options for the advisor model setting, keeping default (Opus 5.6) first and any unavailable stored pick visible. */
export function advisorModelOptions(data: AdvisorModelAnswer | undefined, via: () => string = viaWords): SelectOption[] {
	if (!data) return [{ value: "", label: "Loading…" }];
	const options: SelectOption[] = data.choices.map((choice) => {
		const base = choice.viaMac ? `${choice.label} · ${via()}` : choice.label;
		return {
			value: choice.value,
			label: choice.isDefault ? `${base} (Default)` : base,
			title: choice.value,
		};
	});
	if (data.defaultModel === null) {
		options.unshift({
			value: "",
			label: "Claude Opus 5.6 (Default · unavailable)",
			title: "Requires ANTHROPIC_API_KEY",
		});
	}
	if (data.custom && data.model !== null) {
		const currentKey = modelKey(data.model);
		if (!options.some((option) => option.value === currentKey)) {
			options.push({
				value: currentKey,
				label: data.available ? data.model.modelId : `${data.model.modelId} (unavailable)`,
				title: currentKey,
			});
		}
	}
	return options;
}

/** Parse a dropdown selection into the PUT /advisor-model body (`null` resets to default). */
export function parseAdvisorSelection(value: string, defaultModel: AdvisorModelRef | null): AdvisorModelRef | null {
	if (!value) return null;
	if (defaultModel && value === modelKey(defaultModel)) return null;
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return null;
	return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

export function AdvisorSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(advisorModelQuery(open));
	const [busy, setBusy] = useState(false);
	const [saveError, setSaveError] = useState<string>();

	const options = advisorModelOptions(data);
	const selected = data ? modelKey(data.model) : "";

	const save = async (nextValue: string) => {
		if (!data) return;
		setBusy(true);
		setSaveError(undefined);
		try {
			const model = parseAdvisorSelection(nextValue, data.defaultModel);
			const updated = await api<AdvisorModelAnswer>("/advisor-model", {
				method: "PUT",
				body: JSON.stringify({ model }),
			});
			queryClient.setQueryData(qk.advisorModel, updated);
			toast("success", "Advisor model saved.");
		} catch (failed) {
			setSaveError((failed as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const unavailable = data !== undefined && !data.available;
	const help = error
		? "Couldn't load the advisor model."
		: unavailable && !data.custom
			? "Claude Opus 5.6 requires ANTHROPIC_API_KEY. Pick another model to enable the advisor."
			: unavailable && data.custom
				? "The configured model is unavailable on this deployment. Choose another model."
				: "Second-opinion model used by the advisor tool. Defaults to Claude Opus 5.6.";

	return (
		<section id="setting-advisor" data-page="general" aria-labelledby="advisor-title">
			<h2 id="advisor-title" className="settings-head">
				Advisor
			</h2>
			<div className="settings-card">
				<div className="setting setting-select">
					<RowTile icon={BRAIN_ICON} />
					<span className="setting-text">
						<label htmlFor="advisor-model">Advisor model</label>
						<small className={unavailable ? "setting-blocked" : undefined}>{help}</small>
					</span>
					<select
						id="advisor-model"
						aria-label="Advisor model"
						value={selected}
						disabled={busy || !data || Boolean(error)}
						onChange={(event) => void save(event.currentTarget.value)}
					>
						{options.map((option) => (
							<option key={option.value} value={option.value} title={option.title}>
								{option.label}
							</option>
						))}
					</select>
				</div>
				{saveError && (
					<p id="advisor-model-error" className="connector-error" role="alert">
						{saveError}
					</p>
				)}
			</div>
		</section>
	);
}
