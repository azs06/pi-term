import { memo } from "react";
import { useApp, useConv } from "../../store/hooks.ts";
import { SideHeading, SideRow } from "../common/Icon.tsx";

/** The machines tools can run on: the Mac always (the server lists only those connected, so a missing one is asleep), then the others. */
const DEVICE_ICONS: Record<string, string> = {
	mac: "M4.5 5h11a1 1 0 0 1 1 1v7h-13V6a1 1 0 0 1 1-1ZM2 13h16l-1 2H3Z",
	cloud: "M6 15.5a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 14.3 7.5 3.5 3.5 0 0 1 14 15.5Z",
};

/** #devices: drawn again only when the machines or the connection change (app.js rebuilt it on every frame). */
export const Devices = memo(function Devices() {
	const runners = useConv((c) => c.runners);
	const connected = useApp((s) => s.session.connected);
	const mac = runners.find((runner) => runner.runnerId === "mac");
	const others = runners.filter((runner) => runner.runnerId !== "mac");
	const rows = [{ runner: mac, id: "mac", name: "Mac" }, ...others.map((runner) => ({ runner, id: runner.runnerId, name: runner.runnerId === "cloud" ? "Cloud" : runner.hostname }))];
	return (
		<section id="devices" className="sidebar-section devices" aria-label="Devices">
			<SideHeading text="Devices" />
			{rows.map(({ runner, id, name }) => (
				<SideRow
					key={id}
					icon={DEVICE_ICONS[id] ?? DEVICE_ICONS.mac}
					name={name}
					details={[["device-state", !connected ? "checking" : runner?.online ? "online" : id === "cloud" ? "stopped" : "asleep"]]}
					className="device"
					data-state={!connected ? "unknown" : runner?.online ? "online" : "offline"}
					title={runner?.online ? `Tools run on ${runner.hostname}` : id === "mac" ? "Tools are unavailable until your Mac wakes up" : `${name} is off`}
				/>
			))}
		</section>
	);
});
