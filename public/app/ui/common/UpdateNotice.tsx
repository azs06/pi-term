import { useLayoutEffect, useRef } from "react";
import { dismissUpdate } from "../../lib/version.ts";
import { useApp } from "../../store/hooks.ts";
import { Icon } from "./Icon.tsx";
import { CLOSE_ICON } from "./icons.ts";

/**
 * A newer build is out (lib/version.ts). Reload keeps what is typed (store/unsent.ts). A popover so it shows over an
 * open page (Settings, a diff) too
 */
export function UpdateNotice() {
	const update = useApp((s) => s.ui.update);
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		el.hidePopover?.();
		if (update !== undefined) el.showPopover?.();
	}, [update]);
	return (
		<div id="update-notice" className="toast update-notice surface-raised" role="status" aria-live="polite" popover="manual" hidden={update === undefined} ref={ref}>
			<span>A new version of PiTerm is ready.</span>
			<button type="button" className="primary update-reload" onClick={() => location.reload()}>
				Reload
			</button>
			<button type="button" className="round update-later" aria-label="Not now" title="Not now" onClick={dismissUpdate}>
				<Icon path={CLOSE_ICON} size={16} />
			</button>
		</div>
	);
}
