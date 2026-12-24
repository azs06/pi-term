import { useState } from "react";
import { toast } from "../../lib/toast.ts";
import { modelGroups } from "../../state.js";
import { commit } from "../../store/conversation.ts";
import { useConv, useShallow } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { PageSkeleton } from "../pages/PageSkeleton.tsx";

type Model = ReturnType<typeof modelGroups>[number]["models"][number];

/** What its row says under its name: who is on it, and why it isn't offered though it is on. */
function modelFacts({ users, broken }: Model, on: boolean, last: boolean): string {
	const names = new Intl.ListFormat("en").format(users);
	return [names && `${on ? "Used" : "Still used"} by ${names}`, on && broken && `Not offered now: ${broken}`, last && "At least one stays on"].filter(Boolean).join(" · ");
}

/**
 * Settings → Models: which models the pickers offer, a switch each. The list is the one the socket keeps (every chat's
 * `choices`), so a switch turned on another device turns here too.
 */
export function ModelsSection() {
	const { choices, summaries } = useConv(useShallow((c) => ({ choices: c.choices, summaries: c.summaries })));
	/** The switches being saved, as turned. Not disabled meanwhile (that would drop the keyboard's focus): a second turn waits for the first. */
	const [saving, setSaving] = useState<Readonly<Record<string, boolean>>>({});
	const groups = modelGroups(choices, summaries);
	const isOn = (model: Model) => saving[model.value] ?? model.on;
	const on = groups.flatMap((group) => group.models).filter(isOn).length;

	const turn = async ({ value, label }: Model, to: boolean) => {
		if (value in saving) return;
		setSaving((now) => ({ ...now, [value]: to }));
		try {
			await api("/models", { method: "PATCH", body: JSON.stringify({ models: { [value]: to } }) });
			// This model's only: two answers may come in either order. The socket's list follows.
			commit((state) => void (state.choices = state.choices.map((choice) => (choice.value === value ? { ...choice, off: !to } : choice))), { sync: true });
			// The advisor's select leaves out the ones that are off too.
			void queryClient.invalidateQueries({ queryKey: qk.advisorModel });
		} catch (error) {
			toast("error", `Couldn't turn ${label} ${to ? "on" : "off"}: ${(error as Error).message}`);
		}
		setSaving(({ [value]: _, ...rest }) => rest);
	};

	return (
		<section data-page="models" aria-labelledby="models-title">
			<h2 id="models-title" className="settings-head">
				Models
			</h2>
			<p className="sheet-note">
				Model pickers offer only the ones turned on. Turning one off doesn't change a chat or agent already using it. An agent can have its own list: set it under Configure on the agent's page.
			</p>
			{groups.length === 0 && <PageSkeleton layout="list" label="Loading models" />}
			{groups.map((group) => (
				<section key={group.name} className="models-group" aria-label={group.name}>
					<h3>{group.name}</h3>
					<div className="settings-card">
						{group.models.map((model) => {
							const last = on === 1 && isOn(model);
							const facts = modelFacts(model, isOn(model), last);
							return (
								<label key={model.value} className="setting">
									<span className="setting-text">
										<span>{model.label}</span>
										{facts && <small>{facts}</small>}
									</span>
									<input
										className="switch"
										type="checkbox"
										role="switch"
										checked={isOn(model)}
										disabled={last}
										aria-busy={model.value in saving || undefined}
										onChange={(event) => void turn(model, event.currentTarget.checked)}
									/>
								</label>
							);
						})}
					</div>
				</section>
			))}
		</section>
	);
}
