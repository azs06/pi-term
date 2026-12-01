import { memo } from "react";
import { useApp, useConv } from "../../store/hooks.ts";
import type { Runner } from "../../store/types.ts";
import { Icon } from "../common/Icon.tsx";
import { closeMenu, openMenu, type Rect } from "../common/Menu.tsx";

/** The machines tools can run on: the Mac always (the server lists only those connected, so a missing one is asleep), then the others. */
const DEVICE_ICONS: Record<string, string> = {
	mac: "M4.5 5h11a1 1 0 0 1 1 1v7h-13V6a1 1 0 0 1 1-1ZM2 13h16l-1 2H3Z",
	cloud: "M6 15.5a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 14.3 7.5 3.5 3.5 0 0 1 14 15.5Z",
};

export type DeviceEntry = {
	id: string;
	name: string;
	hostname?: string;
	state: "online" | "offline" | "unknown";
	label: string;
};

/** Derive each machine's display state from the live runners list and socket connection. */
export function deriveDevices(runners: readonly Runner[], connected: boolean): DeviceEntry[] {
	const mac = runners.find((runner) => runner.runnerId === "mac");
	const others = runners.filter((runner) => runner.runnerId !== "mac");
	const raw = [{ runner: mac, id: "mac", name: "Mac" }, ...others.map((runner) => ({ runner, id: runner.runnerId, name: runner.runnerId === "cloud" ? "Cloud" : runner.hostname }))];
	return raw.map(({ runner, id, name }) => ({
		id,
		name,
		hostname: runner?.hostname,
		state: !connected ? "unknown" : runner?.online ? "online" : "offline",
		label: !connected ? "checking" : runner?.online ? "online" : id === "cloud" ? "stopped" : "asleep",
	}));
}

function useDevices(): DeviceEntry[] {
	const runners = useConv((c) => c.runners);
	const connected = useApp((s) => s.session.connected);
	return deriveDevices(runners, connected);
}

/** Subscribed flyout content so live connection/runner changes update while the popover is open. */
function DevicesMenu() {
	const devices = useDevices();
	return (
		<div className="sidebar-flyout" role="presentation">
			<div className="sidebar-flyout-head">Machines</div>
			{devices.map((device) => (
				<button key={device.id} type="button" className="menu-row sidebar-flyout-device" role="menuitem" onClick={closeMenu}>
					<Icon path={DEVICE_ICONS[device.id] ?? DEVICE_ICONS.mac} />
					<span className="sidebar-flyout-main">
						<span>{device.name}</span>
						{device.hostname && device.hostname !== device.name && <span className="sidebar-flyout-meta" title={device.hostname}>{device.hostname}</span>}
					</span>
					<span className="device-flyout-state" data-state={device.state}>
						<span className="device-dot" data-state={device.state} aria-hidden="true"></span>
						<span>{device.label}</span>
					</span>
				</button>
			))}
		</div>
	);
}

function openDevicesMenu(at: Rect): void {
	openMenu(<DevicesMenu />, at, { closeOnMove: true });
}

/**
 * #devices, labelled Machines (the user's own devices are Settings → Devices): docked in the sidebar footer alongside
 * Settings. Shows one live status dot per machine (Mac, Cloud, etc.) and opens a live-subscribed popover with every
 * machine's full state on click, so several stay readable in both the expanded sidebar and the 56px icon rail.
 */
export const Devices = memo(function Devices() {
	const devices = useDevices();
	const connected = useApp((s) => s.session.connected);
	const primary = devices[0]!;
	const summary = devices.map((d) => `${d.name} ${d.label}`).join(" · ");
	const onlineCount = devices.filter((d) => d.state === "online").length;
	const overallState = !connected ? "unknown" : onlineCount > 0 ? "online" : "offline";
	return (
		<button
			type="button"
			id="devices"
			className="devices-pill"
			aria-label={`Machines: ${summary}`}
			aria-haspopup="menu"
			data-state={overallState}
			title={summary}
			data-tip={devices.length === 1 ? primary.name : "Machines"}
			data-tip-sub={devices.length === 1 ? primary.label : summary}
			onClick={(event) => openDevicesMenu(event.currentTarget.getBoundingClientRect())}
		>
			<span className="devices-pill-icon" aria-hidden="true">
				<Icon path={DEVICE_ICONS.mac} />
				<span className="devices-dots">
					{devices.map((device) => (
						<span key={device.id} className="device-dot" data-state={device.state}></span>
					))}
				</span>
			</span>
			<span className="devices-pill-text">
				<span className="devices-pill-name">{devices.length === 1 ? primary.name : `${onlineCount}/${devices.length} online`}</span>
				{devices.length === 1 && <span className="devices-pill-state">{primary.label}</span>}
			</span>
		</button>
	);
});
