import { accessSync, constants, lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Runs build commands inside a bubblewrap sandbox.
 *
 * A sandboxed command sees the system directories read-only, a private /tmp,
 * /proc and /dev, and only the build directories it is given; it cannot see
 * the server's files, other builds, or other processes. The network stays
 * shared: builds download packages.
 */

const AUDIT_ARCH: Record<string, number> = { x64: 0xc000003e, arm64: 0xc00000b7 };
/** Syscalls that change file ownership, with the position of their owner argument. */
const CHOWN_SYSCALLS: Record<string, [number, number][]> = {
  // chown, fchown, lchown, fchownat
  x64: [
    [92, 1],
    [93, 1],
    [94, 1],
    [260, 2],
  ],
  // fchownat, fchown
  arm64: [
    [54, 2],
    [55, 1],
  ],
};

const LD_ABS = 0x20;
const JEQ = 0x15;
const RET = 0x06;
const ALLOW = 0x7fff0000;
const EPERM = 0x00050000 | 1;

interface Insn {
  code: number;
  k: number;
  /** Jump targets by label, for JEQ. */
  jt?: string;
  jf?: string;
  label?: string;
}

/**
 * A seccomp filter that makes changing a file's owner to anyone but the
 * caller fail with EPERM, as it does for an ordinary user outside a sandbox.
 *
 * Inside a user namespace the same call fails with EINVAL instead, because
 * other users do not exist there. Package managers shrug off EPERM (they are
 * used to running unprivileged) but treat EINVAL as a failed installation.
 */
export function chownFilter(arch: string, uid: number, gid: number): Buffer | undefined {
  const audit = AUDIT_ARCH[arch];
  const syscalls = CHOWN_SYSCALLS[arch];
  if (audit === undefined || !syscalls) return undefined;

  const arg = (index: number) => 16 + 8 * index; // low word, little-endian
  const insns: Insn[] = [
    { code: LD_ABS, k: 4 },
    { code: JEQ, k: audit, jf: 'allow' },
    { code: LD_ABS, k: 0 },
  ];
  for (const [nr, ownerArg] of syscalls) insns.push({ code: JEQ, k: nr, jt: `check${ownerArg}` });
  insns.push({ code: RET, k: ALLOW });
  for (const ownerArg of [...new Set(syscalls.map(([, a]) => a))]) {
    insns.push(
      { code: LD_ABS, k: arg(ownerArg), label: `check${ownerArg}` },
      { code: JEQ, k: uid, jt: `group${ownerArg}` },
      { code: JEQ, k: 0xffffffff, jf: 'deny' },
      { code: LD_ABS, k: arg(ownerArg + 1), label: `group${ownerArg}` },
      { code: JEQ, k: gid, jt: 'allow' },
      { code: JEQ, k: 0xffffffff, jt: 'allow', jf: 'deny' },
    );
  }
  insns.push({ code: RET, k: EPERM, label: 'deny' }, { code: RET, k: ALLOW, label: 'allow' });

  const at = (label: string, from: number) => {
    const target = insns.findIndex((i) => i.label === label);
    const offset = target - from - 1;
    if (target < 0 || offset < 0 || offset > 255) throw new Error(`bad jump to ${label}`);
    return offset;
  };
  const out = Buffer.alloc(insns.length * 8);
  insns.forEach((insn, i) => {
    out.writeUInt16LE(insn.code, i * 8);
    out.writeUInt8(insn.jt ? at(insn.jt, i) : 0, i * 8 + 2);
    out.writeUInt8(insn.jf ? at(insn.jf, i) : 0, i * 8 + 3);
    out.writeUInt32LE(insn.k >>> 0, i * 8 + 4);
  });
  return out;
}

export interface Mount {
  /** Path on the host. */
  source: string;
  /** Path inside the sandbox. */
  target: string;
  writable?: boolean;
}

export interface Overlay {
  /** Read-only lower directory. */
  lower: string;
  /** Receives everything written; must be on the same filesystem as `work`. */
  upper: string;
  work: string;
  target: string;
}

export interface SandboxSpec {
  mounts: Mount[];
  overlay?: Overlay;
  cwd: string;
  env: Record<string, string>;
}

export const SANDBOX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir === '') continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/** A command line for run(), with the file it must receive as descriptor 3. */
export interface SandboxedCommand {
  command: string;
  args: string[];
  fd3?: string;
}

export class Sandbox {
  private bwrap: string;
  private filterFile: string | undefined;
  /** How the top-level system directories are provided inside the sandbox. */
  private system: string[] = [];

  constructor(bwrap: string, stateDir: string) {
    // Resolved now: sandboxed commands are started with an empty environment, so no PATH to search later.
    this.bwrap = bwrap.includes('/') ? bwrap : (findOnPath(bwrap) ?? bwrap);
    mkdirSync(stateDir, { recursive: true });
    const filter = chownFilter(process.arch, process.getuid?.() ?? 0, process.getgid?.() ?? 0);
    if (filter) {
      this.filterFile = path.join(stateDir, 'chown.bpf');
      writeFileSync(this.filterFile, filter);
    }

    this.system.push('--ro-bind', '/usr', '/usr');
    // On current distributions these are links into /usr; elsewhere they are real directories.
    for (const dir of ['/bin', '/sbin', '/lib', '/lib64', '/lib32']) {
      let info;
      try {
        info = lstatSync(dir);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) this.system.push('--symlink', readlinkSync(dir), dir);
      else this.system.push('--ro-bind', dir, dir);
    }
    this.system.push('--ro-bind', '/etc', '/etc');
    // resolv.conf is often a link to a file kept elsewhere (under /run, or /mnt/wsl on WSL).
    try {
      const resolv = realpathSync('/etc/resolv.conf');
      if (!resolv.startsWith('/etc/') && !resolv.startsWith('/usr/')) this.system.push('--ro-bind', resolv, resolv);
    } catch {
      // no resolver configuration to share
    }
  }

  /** The command line that runs `command` under `spec`. */
  wrap(spec: SandboxSpec, command: string[]): SandboxedCommand {
    const args = [
      '--unshare-all',
      '--share-net',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      ...this.system,
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
    ];
    if (spec.overlay) {
      const o = spec.overlay;
      args.push('--overlay-src', o.lower, '--overlay', o.upper, o.work, o.target);
    }
    for (const m of spec.mounts) args.push(m.writable ? '--bind' : '--ro-bind', m.source, m.target);
    for (const [name, value] of Object.entries(spec.env)) args.push('--setenv', name, value);
    if (this.filterFile) args.push('--seccomp', '3');
    args.push('--chdir', spec.cwd, '--', ...command);
    return { command: this.bwrap, args, fd3: this.filterFile };
  }
}
