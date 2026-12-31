import { memo } from "react";
import { useApp, useConv } from "../../store/hooks.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOUD_ICON } from "../common/icons.ts";
import { closeMenu, openMenu, type Rect } from "../common/Menu.tsx";
import { deriveMachines, type MachineEntry } from "../machines/machines.ts";

/**
 * Where tools can run: the user's runners (the server lists every paired one, asleep ones with online false), then the
 * sandbox. Settings → Devices is the browsers and phones.
 */
const DEVICE_ICONS: Record<string, string> = {
	mac: "M4.5 5h11a1 1 0 0 1 1 1v7h-13V6a1 1 0 0 1 1-1ZM2 13h16l-1 2H3Z",
	cloud: CLOUD_ICON,
};

export type DeviceEntry = MachineEntry;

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

function machineSummary(machine: MachineEntry): string {
	return `${machine.name} ${machine.label}`;
}

/** Subscribed flyout content so live connection/runner changes update while the popover is open. */
function MachinesMenu() {
	const machines = useMachines();
	return (
		<div className="sidebar-flyout" role="presentation">
			{machines[0]!.id !== "cloud" && <div className="sidebar-flyout-head">Machines</div>}
			{machines.map((machine) => {
				const meta = machineMetaLine(machine);
				return (
					<button key={machine.id} type="button" className="menu-row sidebar-flyout-device" role="menuitem" data-machine={machine.id} onClick={closeMenu}>
						<Icon path={DEVICE_ICONS[machine.id] ?? DEVICE_ICONS.mac} />
						<span className="sidebar-flyout-main">
							<span className="machine-name-line">
								<span className="machine-name">{machine.name}</span>
								{machine.primary && <span className="machine-tag">Default</span>}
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

export const Devices = memo(function Devices() {
	const machines = useMachines();
	const connected = useApp((s) => s.session.connected);
	const primary = machines[0]!;
	const cloudStandby = machines.length === 1 && primary.id === "cloud" && primary.state === "offline";
	const summary = machines.map(machineSummary).join(" · ");
	const onlineCount = machines.filter((d) => d.state === "online").length;
	const overallState = !connected ? "unknown" : onlineCount > 0 ? "online" : "offline";
	const railIcon = machines.length === 1 && primary.id === "cloud" ? DEVICE_ICONS.cloud : DEVICE_ICONS.mac;
	// The sandbox beside them is no machine: it isn't counted.
	const runners = machines.filter((d) => d.id !== "cloud");
	const awake = runners.filter((d) => d.state === "online").length;
	const multiLabel = !connected ? "Machines" : awake === runners.length ? `${runners.length} machine${runners.length === 1 ? "" : "s"}` : `${awake}/${runners.length} machines`;
	return (
		<button
			type="button"
			id="devices"
			className="devices-pill"
			aria-label={`Machines and sandbox: ${summary}`}
			aria-haspopup="menu"
			data-state={overallState}
			title={summary}
			data-tip={machines.length === 1 ? primary.name : "Machines"}
			data-tip-sub={machines.length === 1 ? primary.label : summary}
			onClick={(event) => openMachinesMenu(event.currentTarget.getBoundingClientRect())}
		>
			<span className="devices-pill-icon" aria-hidden="true">
				<Icon path={railIcon} />
				<span className="device-dot" data-state={overallState}></span>
			</span>
			<span className="devices-pill-text">
				<span className="devices-pill-name">{machines.length === 1 ? primary.name : multiLabel}</span>
				{machines.length === 1 && !cloudStandby && <span className="devices-pill-state">{primary.label}</span>}
			</span>
		</button>
	);
});
