import { memo } from "react";
import { useApp, useConv } from "../../store/hooks.ts";
import { Icon } from "../common/Icon.tsx";
import { closeMenu, openMenu, type Rect } from "../common/Menu.tsx";
import { deriveMachines, type MachineEntry } from "../machines/machines.ts";

/**
 * The machines tools can run on (docs/multi-device.md calls this list Machines; Settings → Devices is the browsers and
 * phones): the Mac always (the server lists every paired machine, asleep ones with online false; a missing Mac is
 * unpaired), then the others, then the cloud machine.
 */
const DEVICE_ICONS: Record<string, string> = {
	mac: "M4.5 5h11a1 1 0 0 1 1 1v7h-13V6a1 1 0 0 1 1-1ZM2 13h16l-1 2H3Z",
	cloud: "M6 15.5a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 14.3 7.5 3.5 3.5 0 0 1 14 15.5Z",
};

export type DeviceEntry = MachineEntry;

/** Derive each machine's display state from the live runners list and socket connection (machines.ts deriveMachines). */
export const deriveDevices = deriveMachines;

function useMachines(): MachineEntry[] {
	const runners = useConv((c) => c.runners);
	const connected = useApp((s) => s.session.connected);
	return deriveMachines(runners, connected);
}

/**
 * The line under a machine's name: its hostname (skipping fallbacks that just repeat the name or id, like "mac" under
 * "Mac" or "cloud" under "Cloud"), or with several its platform, when one disconnected was last seen, and its hostname.
 */
export function machineMetaLine(machine: MachineEntry): string | undefined {
	const rawHost = machine.hostname?.trim();
	const host =
		rawHost && rawHost.toLowerCase() !== machine.name.toLowerCase() && rawHost.toLowerCase() !== machine.id.toLowerCase()
			? rawHost
			: undefined;
	const parts = [machine.platform, machine.seen, host].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** One machine's compact summary text without repeating its name (e.g. "Cloud only", not "Cloud cloud only"). */
function machineSummary(machine: MachineEntry): string {
	return machine.label === "cloud only" ? "Cloud only" : `${machine.name} ${machine.label}`;
}

/** Subscribed flyout content so live connection/runner changes update while the popover is open. */
function MachinesMenu() {
	const machines = useMachines();
	return (
		<div className="sidebar-flyout" role="presentation">
			<div className="sidebar-flyout-head">Machines</div>
			{machines.map((machine) => {
				const meta = machineMetaLine(machine);
				return (
					<button key={machine.id} type="button" className="menu-row sidebar-flyout-device" role="menuitem" data-machine={machine.id} onClick={closeMenu}>
						<Icon path={DEVICE_ICONS[machine.id] ?? DEVICE_ICONS.mac} />
						<span className="sidebar-flyout-main">
							<span className="machine-name-line">
								<span className="machine-name">{machine.name}</span>
								{machine.primary && <span className="machine-tag">Primary</span>}
								{machine.restricted && (
									<span className="machine-tag machine-tag-restricted" title="Restricted: only the agent's file and shell tools run here (no GitHub, workspace sync, Artifacts or relay)">
										Restricted
									</span>
								)}
							</span>
							{meta && (
								<span className="sidebar-flyout-meta" title={meta}>
									{meta}
								</span>
							)}
						</span>
						<span className="device-flyout-state" data-state={machine.state} title={machine.label}>
							<span className="device-dot" data-state={machine.state} aria-hidden="true"></span>
							<span className="visually-hidden">{machine.label}</span>
						</span>
					</button>
				);
			})}
		</div>
	);
}

function openMachinesMenu(at: Rect): void {
	openMenu(<MachinesMenu />, at, { closeOnMove: true });
}

/**
 * #devices: the Machines pill (the user's own devices are Settings → Devices), docked in the sidebar footer alongside
 * Settings. Shows one live status dot per machine (Mac, Cloud, etc.) and opens a live-subscribed popover with every
 * machine's full state on click, so several machines stay readable in both the expanded sidebar and the 56px icon rail.
 */
export const Devices = memo(function Devices() {
	const machines = useMachines();
	const connected = useApp((s) => s.session.connected);
	const primary = machines[0]!;
	const cloudOnly = machines.length === 1 && primary.label === "cloud only";
	const summary = machines.map(machineSummary).join(" · ");
	const onlineCount = machines.filter((d) => d.state === "online").length;
	const overallState = !connected ? "unknown" : onlineCount > 0 ? "online" : "offline";
	const railIcon = machines.length === 1 && primary.id === "cloud" ? DEVICE_ICONS.cloud : DEVICE_ICONS.mac;
	return (
		<button
			type="button"
			id="devices"
			className="devices-pill"
			aria-label={`Machines: ${summary}`}
			aria-haspopup="menu"
			data-state={overallState}
			title={summary}
			data-tip={machines.length === 1 ? (cloudOnly ? "Cloud only" : primary.name) : "Machines"}
			data-tip-sub={machines.length === 1 ? (cloudOnly ? undefined : primary.label) : summary}
			onClick={(event) => openMachinesMenu(event.currentTarget.getBoundingClientRect())}
		>
			<span className="devices-pill-icon" aria-hidden="true">
				<Icon path={railIcon} />
				<span className="devices-dots">
					{machines.map((machine) => (
						<span key={machine.id} className="device-dot" data-state={machine.state}></span>
					))}
				</span>
			</span>
			<span className="devices-pill-text">
				<span className="devices-pill-name">{machines.length === 1 ? (cloudOnly ? "Cloud only" : primary.name) : `${onlineCount}/${machines.length} online`}</span>
				{machines.length === 1 && !cloudOnly && <span className="devices-pill-state">{primary.label}</span>}
			</span>
		</button>
	);
});
