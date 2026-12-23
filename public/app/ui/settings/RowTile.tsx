import { Icon } from "../common/Icon.tsx";

/**
 * What starts every row in Settings: an icon, or a name's first letter for a service. Neutral unless `online`: green says
 * a machine or device is there now, never that a setting is on (its switch says that).
 */
export function RowTile({ icon, letter, online, add, iconClass }: { icon?: string; letter?: string; online?: boolean; add?: boolean; iconClass?: string }) {
	return (
		<span className={add ? "setting-icon-tile setting-icon-add" : "setting-icon-tile"} data-online={online ? "true" : undefined} aria-hidden="true">
			{icon !== undefined ? <Icon path={icon} size={18} className={iconClass} /> : letter?.slice(0, 1).toUpperCase()}
		</span>
	);
}
