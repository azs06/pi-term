/*
 * Where something runs, as a list to pick from: Auto, the user's runners, the sandbox (docs/where-it-runs.md). It only
 * draws the options (machines.ts wherePlaces) and says which was picked.
 */
import { useId } from "react";
import { settingsHash } from "../../state.js";
import type { PlaceOption } from "./machines.ts";

type PlacePickerProps = {
	options: readonly PlaceOption[];
	/** The option picked, by its id. */
	value: string | undefined;
	onChange: (id: string) => void;
	/** Nothing can be picked now, as while a request is out. */
	disabled?: boolean;
	/** The list's name to a screen reader. */
	label?: string;
	/** The link to Settings was followed: close what covers it. */
	onSettings?: () => void;
};

export function PlacePicker({ options, value, onChange, disabled = false, label = "Where it runs", onSettings }: PlacePickerProps) {
	const id = useId();
	const row = (option: PlaceOption) => (
		<div key={option.id} className="machine-option" data-picked={value === option.id ? "" : undefined} data-unavailable={option.disabled ? "" : undefined}>
			<label>
				<input
					type="radio"
					name={id}
					value={option.id}
					checked={value === option.id}
					disabled={disabled || option.disabled !== undefined}
					aria-labelledby={`${id}-${option.id}-name`}
					aria-describedby={`${id}-${option.id}-detail`}
					onChange={() => onChange(option.id)}
				/>
				<span className="machine-option-main">
					<span id={`${id}-${option.id}-name`} className="machine-name">
						{option.name}
					</span>
					<span id={`${id}-${option.id}-detail`} className="machine-option-meta place-detail">
						{option.dot && <span className="device-dot" data-state={option.dot} aria-hidden="true"></span>}
						<span>{option.disabled ?? option.detail}</span>
					</span>
				</span>
			</label>
			{option.settings && (
				<a className="link-button place-settings" href={settingsHash("runners")} aria-label={`${option.name} in Settings`} onClick={onSettings}>
					Settings
				</a>
			)}
		</div>
	);
	const runners = options.filter((o) => o.group === "runner");
	return (
		<div className="machine-options place-picker" role="radiogroup" aria-label={label}>
			{options.filter((o) => o.group === "auto").map(row)}
			{runners.length > 0 && (
				<div className="place-group" role="group" aria-labelledby={`${id}-runners`}>
					<p id={`${id}-runners`} className="place-group-title">
						Machines
					</p>
					{runners.map(row)}
				</div>
			)}
			{options.filter((o) => o.group === "sandbox").map(row)}
		</div>
	);
}
