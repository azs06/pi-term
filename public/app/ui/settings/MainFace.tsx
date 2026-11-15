/*
 * Main's face, in Settings' General page: Main has no agent sheet, so the agent sheet's Face section (FacePicker) is
 * here. A pick is saved at once (Settings has no Save), on the server (PATCH /main), so every device's Main wears it as
 * soon as the server sends the rows again.
 */
import { useEffect, useState } from "react";
import { avatarText } from "../../state.js";
import { api } from "../../store/queries.ts";
import { useMainTile } from "../agents/main.ts";
import { FacePicker } from "../agents/FacePicker.tsx";
import { type FaceId, faceOf } from "../common/faces.ts";

export function MainFaceSection() {
	const tile = useMainTile();
	const face = faceOf(tile);
	/** A pick saved (or being saved) that the rows don't say yet: shown pressed until they do. */
	const [pending, setPending] = useState<FaceId | "">();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	// The rows changed (this pick arriving, or another device's): they are what Main wears now.
	useEffect(() => setPending(undefined), [face]);

	const pick = async (next: FaceId | "") => {
		if (saving || next === ((pending ?? face) || "")) return;
		setSaving(true);
		setPending(next);
		setError(undefined);
		try {
			await api("/main", { method: "PATCH", body: JSON.stringify({ face: next || null }) });
		} catch (failed) {
			setPending(undefined);
			setError(`Main's face wasn't saved: ${(failed as Error).message}`);
		} finally {
			setSaving(false);
		}
	};

	const shown = pending === undefined ? face : pending || undefined;
	return <FacePicker data-page="general" className="main-face" face={shown} name="Main" letter={avatarText(tile)} error={error} busy={saving} heading="Main's face" headingId="main-face-title" headingClassName="settings-head" onPick={(next) => void pick(next)} />;
}
