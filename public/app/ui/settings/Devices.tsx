/*
 * Settings → Devices (General): the browsers, Home Screen apps and `pt` installs the user talks to the agent from
 * (src/push/devices.ts), from GET /devices, newest first. A row opens its sheet: rename it, send it a test
 * notification, or remove it. Not the machines tools run on: those are the sidebar's Machines.
 */
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { useNow } from "../../lib/time.ts";
import { ago } from "../../state.js";
import { deviceId } from "../../store/device.ts";
import { useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { BACK_ICON, CHEVRON_RIGHT_ICON, CLOSE_ICON } from "../common/icons.ts";
import { type Device, devicesQuery } from "./types.ts";

const DEVICE_KINDS: Record<Device["kind"], { label: string; icon: string }> = {
	web: { label: "Browser", icon: "M3.5 4.5h13a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM2.5 8h15" },
	pwa: { label: "App on the Home Screen", icon: "M6.5 2.5h7a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1ZM9 15h2" },
	pt: { label: "pt in a terminal", icon: "M3.5 4.5h13a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM6 8l2.5 2L6 12M10 12.5h4" },
};
const kindOf = (device: Device) => DEVICE_KINDS[device.kind] ?? DEVICE_KINDS.web;

/** What the user called it, else its automatic label ("iPhone · Safari", "pt on studio"). */
export const deviceName = (device: Device): string => device.name || device.autoLabel || kindOf(device).label;

/** On screen now, connected but not in sight, or when it was last seen. */
export function lastSeen(device: Device, now = Date.now()): string {
	if (device.viewing) return "Active now";
	if (device.online) return "Open";
	return now - device.lastSeenAt < 60_000 ? "Seen just now" : `Seen ${ago(device.lastSeenAt, now)}`;
}

/** A row's second line: "This device · Active now · Alerts on". */
export function deviceAbout(device: Device, now = Date.now(), self = deviceId): string {
	return [device.id === self && "This device", lastSeen(device, now), device.alerts && "Alerts on"].filter(Boolean).join(" · ");
}

const refresh = () => queryClient.invalidateQueries({ queryKey: qk.devices });

/** How many devices the list shows before "Show all": every browser that ever opened PiTerm stays listed. */
export const DEVICES_SHOWN = 5;

export function DevicesSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(devicesQuery(open));
	const onSettings = useTab() === "settings";
	const now = useNow();
	/** The device whose sheet is open, by id: its row as last listed is what the sheet shows. */
	const [picked, setPicked] = useState<string>();
	const [all, setAll] = useState(false);
	const devices = data ?? [];
	const listed = all ? devices : devices.slice(0, DEVICES_SHOWN);
	const shown = picked === undefined ? undefined : devices.find((device) => device.id === picked);
	// With none to list, a line under the section's heading, not grey text alone in a card (Approvals' Grants).
	const note = error ? "Couldn't load your devices." : data && devices.length === 0 ? "No devices yet." : undefined;
	return (
		<section data-page="general" aria-labelledby="devices-title">
			<h2 id="devices-title" className="settings-head">
				Devices
			</h2>
			{note !== undefined && <p className="sheet-note">{note}</p>}
			<div id="devices-list" className="settings-card device-list" hidden={devices.length === 0}>
				{listed.map((device) => (
					<button key={device.id} type="button" className="setting setting-link device-row" data-device={device.id} data-viewing={device.viewing} onClick={() => setPicked(device.id)}>
						<span className="setting-icon-tile" data-online={device.viewing ? "true" : undefined} aria-hidden="true">
							<Icon path={kindOf(device).icon} size={18} className="icon device-kind" />
						</span>
						<span className="setting-text">
							<span className="device-name">{deviceName(device)}</span>
							<small>{deviceAbout(device, now)}</small>
						</span>
						{device.viewing && (
							<span className="setting-live-pill">
								<span className="setting-live-dot" aria-hidden="true" />
								Active
							</span>
						)}
						<Icon path={CHEVRON_RIGHT_ICON} size={16} className="icon setting-chevron" />
					</button>
				))}
				{devices.length > DEVICES_SHOWN && (
					<button type="button" className="setting setting-link device-more" aria-expanded={all} aria-controls="devices-list" onClick={() => setAll((was) => !was)}>
						<span className="setting-text">{all ? "Show fewer" : `Show all ${devices.length} devices`}</span>
					</button>
				)}
			</div>
			{/* Settings leaving (Back, or the URL) takes the sheet with it. */}
			<DeviceSheet device={onSettings ? shown : undefined} onClose={() => setPicked(undefined)} />
		</section>
	);
}

type Pane = "actions" | "rename";

/** #device-sheet: one device's actions, and its rename form. Remove asks first (confirm.ts), over the sheet. */
function DeviceSheet({ device, onClose }: { device: Device | undefined; onClose: () => void }) {
	const [pane, setPane] = useState<Pane>("actions");
	const [saving, setSaving] = useState(false);
	const [testing, setTesting] = useState(false);
	const [failure, setFailure] = useState<string>();
	const field = useRef<HTMLInputElement>(null);
	const id = device?.id;
	// Each opening starts on the device's actions.
	useEffect(() => {
		setPane("actions");
		setFailure(undefined);
	}, [id]);
	useEffect(() => {
		if (pane === "rename") field.current?.focus();
	}, [pane]);

	const name = device ? deviceName(device) : "Device";
	const path = device ? `/devices/${encodeURIComponent(device.id)}` : "";
	const self = device?.id === deviceId;
	const rename = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setSaving(true);
		setFailure(undefined);
		try {
			await api(path, { method: "PATCH", body: JSON.stringify({ name: field.current?.value.trim() ?? "" }) });
			onClose();
			await refresh();
		} catch (failed) {
			setFailure((failed as Error).message);
		} finally {
			setSaving(false);
		}
	};
	const test = async () => {
		if (!device) return;
		setTesting(true);
		try {
			await api(`/push/test?device=${encodeURIComponent(device.id)}`, { method: "POST" });
			toast("info", `Test notification sent to ${name}.`);
		} catch (failed) {
			toast("error", `Could not send a test: ${(failed as Error).message}`);
		} finally {
			setTesting(false);
		}
	};
	const remove = () =>
		askToConfirm({
			title: `Remove ${name}?`,
			body: `It comes off this list and stops getting alerts${device?.online ? ", and its open pages disconnect" : ""}. It isn't signed out: using PiTerm there again puts it back on the list.`,
			action: "Remove",
			run: async () => {
				await api(path, { method: "DELETE" });
				onClose();
				toast("info", `${name} removed.`);
				await refresh();
			},
		});

	return (
		<Dialog open={device !== undefined} onClose={onClose} closeOnBackdrop id="device-sheet" className="sheet modal device-sheet" aria-labelledby="device-sheet-title">
			<header className="panel-head">
				<button type="button" id="device-sheet-back" className="icon-button" aria-label="Back" title="Back" hidden={pane === "actions"} onClick={() => setPane("actions")}>
					<Icon path={BACK_ICON} size={20} />
				</button>
				<h2 id="device-sheet-title">{pane === "rename" ? "Rename" : name}</h2>
				<button type="button" id="device-sheet-close" className="icon-button" aria-label="Close" title="Close" onClick={onClose}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			{device && (
				<div className="modal-body">
					<div id="device-sheet-actions" hidden={pane !== "actions"}>
						<p id="device-sheet-about" className="sheet-note">
							{[self ? "This device" : kindOf(device).label, device.name && device.autoLabel, lastSeen(device)].filter(Boolean).join(" · ")}
						</p>
						<div className="settings-card">
							<button type="button" id="device-rename" className="setting setting-link" onClick={() => setPane("rename")}>
								<span className="setting-text">Rename</span>
								<Icon path={CHEVRON_RIGHT_ICON} size={16} />
							</button>
							{/* A test goes through the push service, so only to a device that turned its alerts on. */}
							<button type="button" id="device-test" className="setting setting-link" disabled={!device.alerts || testing} onClick={() => void test()}>
								<span className="setting-text">
									<span>Send a test notification</span>
									<small>{device.alerts ? "Sent even while it's in use" : "Alerts are off on this device"}</small>
								</span>
							</button>
							{/* Not this device: in use, it would list itself again at once. Its Alerts switch turns its alerts off. */}
							{!self && (
								<button type="button" id="device-remove" className="setting setting-link setting-danger" onClick={remove}>
									<span className="setting-text">Remove</span>
								</button>
							)}
						</div>
					</div>
					<form key={device.id} id="device-rename-form" className="connector-form settings-card" noValidate hidden={pane !== "rename"} onSubmit={(event) => void rename(event)}>
						<label>
							Name
							<input ref={field} name="name" maxLength={60} autoComplete="off" defaultValue={device.name ?? ""} placeholder={device.autoLabel} />
							{device.autoLabel && <small>{`Leave it empty for ${device.autoLabel}.`}</small>}
						</label>
						<p id="device-rename-error" className="connector-error" role="alert" hidden={failure === undefined}>
							{failure}
						</p>
						<button type="submit" className="primary" disabled={saving}>
							Save
						</button>
					</form>
				</div>
			)}
		</Dialog>
	);
}
