import { describe, expect, it } from "vitest";
import {
	AF_VSOCK,
	AUDIT_ARCH_AARCH64,
	AUDIT_ARCH_ARM,
	AUDIT_ARCH_I386,
	AUDIT_ARCH_X86_64,
	SECCOMP_RET_ALLOW,
	SECCOMP_RET_EPERM,
	vsockFilter,
} from "./seccomp.ts";

/**
 * Runs the filter the way the kernel does, for the instructions it uses: loads from `struct seccomp_data`, jumps on
 * equal or greater-or-equal, and returns.
 */
function run(filter: Buffer, call: { arch: number; nr: number; args?: number[] }): number {
	const data = Buffer.alloc(64);
	data.writeUInt32LE(call.nr >>> 0, 0);
	data.writeUInt32LE(call.arch >>> 0, 4);
	(call.args ?? []).forEach((arg, i) => data.writeBigUInt64LE(BigInt(arg), 16 + i * 8));
	let acc = 0;
	for (let pc = 0; pc < filter.length / 8; pc++) {
		const code = filter.readUInt16LE(pc * 8);
		const jt = filter.readUInt8(pc * 8 + 2);
		const jf = filter.readUInt8(pc * 8 + 3);
		const k = filter.readUInt32LE(pc * 8 + 4);
		if (code === 0x20) acc = data.readUInt32LE(k);
		else if (code === 0x15) pc += acc === k ? jt : jf;
		else if (code === 0x35) pc += acc >= k ? jt : jf;
		else if (code === 0x06) return k;
		else throw new Error(`unexpected instruction ${code}`);
	}
	throw new Error("fell off the end");
}

const AF_INET = 2;
const AF_UNIX = 1;

describe("the vsock filter for commands on WSL 2", () => {
	const filter = vsockFilter();

	it("refuses vsock sockets on x86-64 and arm64, and allows every other socket", () => {
		expect(run(filter, { arch: AUDIT_ARCH_X86_64, nr: 41, args: [AF_VSOCK, 1, 0] })).toBe(SECCOMP_RET_EPERM);
		expect(run(filter, { arch: AUDIT_ARCH_AARCH64, nr: 198, args: [AF_VSOCK, 1, 0] })).toBe(SECCOMP_RET_EPERM);
		for (const domain of [AF_UNIX, AF_INET, 10, 16]) {
			expect(run(filter, { arch: AUDIT_ARCH_X86_64, nr: 41, args: [domain, 1, 0] })).toBe(SECCOMP_RET_ALLOW);
			expect(run(filter, { arch: AUDIT_ARCH_AARCH64, nr: 198, args: [domain, 1, 0] })).toBe(SECCOMP_RET_ALLOW);
		}
	});

	it("refuses io_uring, which opens sockets without the socket call", () => {
		for (const arch of [AUDIT_ARCH_X86_64, AUDIT_ARCH_AARCH64, AUDIT_ARCH_I386, AUDIT_ARCH_ARM]) expect(run(filter, { arch, nr: 425 })).toBe(SECCOMP_RET_EPERM);
	});

	it("covers 32-bit calls: their vsock sockets, socketcall (whose arguments it cannot read), and x32", () => {
		expect(run(filter, { arch: AUDIT_ARCH_I386, nr: 359, args: [AF_VSOCK] })).toBe(SECCOMP_RET_EPERM);
		expect(run(filter, { arch: AUDIT_ARCH_I386, nr: 359, args: [AF_INET] })).toBe(SECCOMP_RET_ALLOW);
		expect(run(filter, { arch: AUDIT_ARCH_I386, nr: 102, args: [1] })).toBe(SECCOMP_RET_EPERM);
		expect(run(filter, { arch: AUDIT_ARCH_ARM, nr: 281, args: [AF_VSOCK] })).toBe(SECCOMP_RET_EPERM);
		expect(run(filter, { arch: AUDIT_ARCH_ARM, nr: 281, args: [AF_INET] })).toBe(SECCOMP_RET_ALLOW);
		expect(run(filter, { arch: AUDIT_ARCH_X86_64, nr: 0x40000000 | 41, args: [AF_VSOCK] })).toBe(SECCOMP_RET_EPERM);
	});

	it("allows every other call, and other architectures", () => {
		for (const nr of [0, 1, 2, 56, 59, 60, 231, 435]) expect(run(filter, { arch: AUDIT_ARCH_X86_64, nr, args: [AF_VSOCK] })).toBe(SECCOMP_RET_ALLOW);
		for (const nr of [56, 63, 64, 93, 220, 221]) expect(run(filter, { arch: AUDIT_ARCH_AARCH64, nr, args: [AF_VSOCK] })).toBe(SECCOMP_RET_ALLOW);
		expect(run(filter, { arch: 0xc00000f3, nr: 198, args: [AF_VSOCK] })).toBe(SECCOMP_RET_ALLOW);
	});

	it("is whole instructions, as bubblewrap reads them", () => {
		expect(filter.length % 8).toBe(0);
		expect(filter.length / 8).toBeLessThan(64);
	});
});
