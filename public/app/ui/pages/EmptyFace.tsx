import { useMainTile } from "../agents/main.ts";
import { Avatar, Icon } from "../common/Icon.tsx";

export function EmptyFace({ icon, asleep = false }: { icon: string; asleep?: boolean }) {
	const main = useMainTile();
	return (
		<span className="empty-illustration" aria-hidden="true">
			<Avatar agent={main} expression={asleep ? "asleep" : "ready"} className="agent-avatar face-state-art" />
			<span className="empty-illustration-badge"><Icon path={icon} size={14} /></span>
		</span>
	);
}
