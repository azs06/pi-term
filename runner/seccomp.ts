/**
 * A seccomp filter for commands on WSL 2, which bubblewrap loads (`--seccomp`): it refuses vsock sockets, WSL's channel
 * to Windows. Network namespaces do not cover vsock, so without the filter a command in its own network namespace could
 * still connect to services the Windows host offers the WSL VM, the way WSL's interop servers reach it. io_uring is
 * refused too, as it can open sockets without the `socket` call; programs that use it fall back to plain calls.
 *
 * Classic BPF over `struct seccomp_data` (nr at 0, arch at 4, args from 16), for the architectures WSL runs on (x86-64
 * and arm64) and their 32-bit modes. Everything else is allowed: the filter adds one refusal, not a policy.
 */

const LD_W_ABS = 0x20;
const JEQ_K = 0x15;
const JGE_K = 0x35;
const RET_K = 0x06;

export const SECCOMP_RET_ALLOW = 0x7fff0000;
/** SECCOMP_RET_ERRNO with EPERM: the call fails as not permitted, which is what it is. */
export const SECCOMP_RET_EPERM = 0x00050000 | 1;

export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const AUDIT_ARCH_AARCH64 = 0xc00000b7;
export const AUDIT_ARCH_I386 = 0x40000003;
export const AUDIT_ARCH_ARM = 0x40000028;
export const AF_VSOCK = 40;

/** x86-64's x32 calls carry this bit; nothing on WSL uses them, so they are refused rather than numbered too. */
const X32_BIT = 0x40000000;
const IO_URING_SETUP = 425;
/** 32-bit x86 and ARM: socketcall multiplexes socket calls behind a pointer the filter cannot read, so it is refused. */
const SOCKETCALL = 102;

type Insn = { code: number; jt?: string; jf?: string; k: number; label?: string };

/** Each architecture: its `socket` number, and whether to refuse socketcall and x32 calls. */
const ARCHES: readonly { arch: number; name: string; socket: number; socketcall?: boolean; x32?: boolean }[] = [
	{ arch: AUDIT_ARCH_X86_64, name: "x86_64", socket: 41, x32: true },
	{ arch: AUDIT_ARCH_AARCH64, name: "aarch64", socket: 198 },
	{ arch: AUDIT_ARCH_I386, name: "i386", socket: 359, socketcall: true },
	{ arch: AUDIT_ARCH_ARM, name: "arm", socket: 281, socketcall: true },
];

function program(): Insn[] {
	const insns: Insn[] = [{ code: LD_W_ABS, k: 4 }];
	for (const { arch, name } of ARCHES) insns.push({ code: JEQ_K, k: arch, jt: name });
	insns.push({ code: RET_K, k: SECCOMP_RET_ALLOW });
	for (const { name, socket, socketcall, x32 } of ARCHES) {
		insns.push({ code: LD_W_ABS, k: 0, label: name });
		if (x32) insns.push({ code: JGE_K, k: X32_BIT, jt: "deny" });
		if (socketcall) insns.push({ code: JEQ_K, k: SOCKETCALL, jt: "deny" });
		insns.push({ code: JEQ_K, k: socket, jt: "socket" }, { code: JEQ_K, k: IO_URING_SETUP, jt: "deny" }, { code: RET_K, k: SECCOMP_RET_ALLOW });
	}
	// socket(domain, ...): the domain is an int, the low half of the first argument on these little-endian machines.
	insns.push({ code: LD_W_ABS, k: 16, label: "socket" }, { code: JEQ_K, k: AF_VSOCK, jt: "deny" }, { code: RET_K, k: SECCOMP_RET_ALLOW });
	insns.push({ code: RET_K, k: SECCOMP_RET_EPERM, label: "deny" });
	return insns;
}

/** The filter as bubblewrap reads it: `struct sock_filter` entries (u16 code, u8 jt, u8 jf, u32 k), little-endian. */
export function vsockFilter(): Buffer {
	const insns = program();
	const at = new Map(insns.flatMap((insn, i) => (insn.label ? [[insn.label, i] as const] : [])));
	const offset = (from: number, label: string | undefined) => {
		if (label === undefined) return 0;
		const to = at.get(label);
		if (to === undefined || to <= from || to - from - 1 > 255) throw new Error(`bad jump to ${label}`);
		return to - from - 1;
	};
	const out = Buffer.alloc(insns.length * 8);
	insns.forEach((insn, i) => {
		out.writeUInt16LE(insn.code, i * 8);
		out.writeUInt8(offset(i, insn.jt), i * 8 + 2);
		out.writeUInt8(offset(i, insn.jf), i * 8 + 3);
		out.writeUInt32LE(insn.k >>> 0, i * 8 + 4);
	});
	return out;
}
