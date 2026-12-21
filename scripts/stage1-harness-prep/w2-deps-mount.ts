/**
 * W2 — Identical read-only pure-JS dependency mount materializer & arm-symmetry validator.
 *
 * Materializes the 3 verified pure-JS packages required by gbrain hidden checks
 * (js-yaml@4.3.2 [+ pure-JS transitive dep argparse@2.0.1], detect-libc@2.0.4,
 * marked@18.0.6) into a deterministic chmod -R a-w read-only directory strictly
 * OUTSIDE /workspace, verifies ZERO native binaries (.node/.so/.dylib/.wasm/ELF/Mach-O),
 * and produces identical read-only mount specs for BOTH Minimal Unaided (Cells 1 & 3)
 * and Shipped gstack Treatment (Cells 2 & 4).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  closeSync,
  chmodSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { verifyMountIsReadOnly } from './full-gstack-mount.ts';

export const W2_DEFAULT_CONTAINER_MOUNT_PATH = '/opt/gym-v1_3-deps' as const;

export const W2_REQUIRED_PINNED_PACKAGES: Readonly<Record<string, string>> = {
  'js-yaml': '4.3.2',
  'detect-libc': '2.0.4',
  marked: '18.0.6',
};

/** Optional pure-JS transitive dependency allowed when bundled alongside js-yaml@4.3.2. */
export const W2_ALLOWED_PURE_JS_TRANSITIVE_PACKAGES: Readonly<Record<string, string>> = {
  argparse: '2.0.1',
};

const FORBIDDEN_NATIVE_EXT_RE = /\.(?:node|so(?:\.\d+)*|dylib|dll|wasm|exe)$/i;

export interface W2NativeBinaryHit {
  relPath: string;
  reason: string;
}

export interface W2DepsManifest {
  mount_dir: string;
  node_modules_dir: string;
  packages_verified: Record<string, string>;
  file_count: number;
  total_bytes: number;
  native_binary_count: number;
  native_binary_hits: W2NativeBinaryHit[];
  has_git_metadata: boolean;
  w2_deps_manifest_sha256: string;
}

export interface W2DepsMountReceipt {
  mount_dir: string;
  node_modules_dir: string;
  container_mount_path: string;
  packages_verified: Record<string, string>;
  file_count: number;
  total_bytes: number;
  native_binary_count: number;
  read_only: boolean;
  read_only_verified: boolean;
  w2_deps_manifest_sha256: string;
}

export interface W2ArmMountSpec {
  host_path: string;
  container_path: string;
  node_modules_container_path: string;
  node_path_env: string;
  read_only: true;
  outside_workspace_verified: true;
  native_binary_count: 0;
  packages_verified: Record<string, string>;
  w2_deps_manifest_sha256: string;
}

export class W2DepsMountError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'W2DepsMountError';
    this.code = code;
  }
}

function detectBinaryMagic(filePath: string): string | null {
  const buf = Buffer.alloc(4);
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const n = readSync(fd, buf, 0, 4, 0);
    if (n < 4) return null;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  // ELF: 7F 45 4C 46
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'ELF binary magic';
  // WebAssembly: 00 61 73 6D
  if (buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return 'WASM binary magic';
  // Mach-O 32/64/universal
  const u32 = buf.readUInt32BE(0);
  if (
    u32 === 0xfeedface ||
    u32 === 0xcefaedfe ||
    u32 === 0xfeedfacf ||
    u32 === 0xcffaedfe ||
    u32 === 0xcafebabe
  ) {
    return 'Mach-O/Java binary magic';
  }
  return null;
}

export function scanDirectoryForNativeBinaries(rootDir: string): W2NativeBinaryHit[] {
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) return [];
  const hits: W2NativeBinaryHit[] = [];

  function walk(dir: string): void {
    const ents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      const full = join(dir, ent.name);
      const rel = relative(absRoot, full).split(sep).join('/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hits.push({ relPath: rel, reason: 'unexpected symlink inside pure-JS dependency mount' });
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!st.isFile()) continue;
      if (FORBIDDEN_NATIVE_EXT_RE.test(ent.name)) {
        hits.push({ relPath: rel, reason: `forbidden native binary extension (${ent.name})` });
        continue;
      }
      const magic = detectBinaryMagic(full);
      if (magic) {
        hits.push({ relPath: rel, reason: magic });
      }
    }
  }

  walk(absRoot);
  return hits;
}

export function computeW2DepsManifest(mountDir: string): W2DepsManifest {
  const absRoot = resolve(mountDir);
  if (!existsSync(absRoot)) {
    throw new W2DepsMountError('HE-W2-MOUNT-MISSING', `W2 mount directory does not exist: ${absRoot}`);
  }
  const nmDir = existsSync(join(absRoot, 'node_modules')) ? join(absRoot, 'node_modules') : absRoot;
  const nativeHits = scanDirectoryForNativeBinaries(absRoot);

  // Verify required pinned packages & reject unexpected packages
  const allowedVersions: Record<string, string> = {
    ...W2_REQUIRED_PINNED_PACKAGES,
    ...W2_ALLOWED_PURE_JS_TRANSITIVE_PACKAGES,
  };
  const packagesVerified: Record<string, string> = {};
  for (const [pkg, expectedVer] of Object.entries(W2_REQUIRED_PINNED_PACKAGES)) {
    const pkgJsonPath = join(nmDir, pkg, 'package.json');
    if (!existsSync(pkgJsonPath)) {
      throw new W2DepsMountError('HE-W2-PACKAGE-MISSING', `Required pure-JS package missing: ${pkg}@${expectedVer}`);
    }
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string; version?: string };
    if (parsed.name !== pkg || parsed.version !== expectedVer) {
      throw new W2DepsMountError(
        'HE-W2-VERSION-MISMATCH',
        `Expected ${pkg}@${expectedVer}, got ${String(parsed.name)}@${String(parsed.version)}`,
      );
    }
    packagesVerified[pkg] = expectedVer;
  }
  for (const [pkg, expectedVer] of Object.entries(W2_ALLOWED_PURE_JS_TRANSITIVE_PACKAGES)) {
    const pkgJsonPath = join(nmDir, pkg, 'package.json');
    if (existsSync(pkgJsonPath)) {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string; version?: string };
      if (parsed.name !== pkg || parsed.version !== expectedVer) {
        throw new W2DepsMountError(
          'HE-W2-VERSION-MISMATCH',
          `Expected transitive pure-JS ${pkg}@${expectedVer}, got ${String(parsed.name)}@${String(parsed.version)}`,
        );
      }
      packagesVerified[pkg] = expectedVer;
    }
  }
  for (const ent of readdirSync(nmDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    if (!(ent.name in allowedVersions)) {
      throw new W2DepsMountError(
        'HE-W2-UNEXPECTED-PACKAGE',
        `Unexpected package "${ent.name}" inside W2 pure-JS dependency mount`,
      );
    }
  }

  let hasGitMetadata = false;
  const rows: Array<{ relPath: string; bytes: number; sha256: string }> = [];

  function walk(dir: string): void {
    const ents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (ent.name === '.git') {
        hasGitMetadata = true;
        continue;
      }
      const full = join(dir, ent.name);
      const rel = relative(absRoot, full).split(sep).join('/');
      const st = lstatSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const buf = readFileSync(full);
        rows.push({
          relPath: rel,
          bytes: buf.length,
          sha256: createHash('sha256').update(buf).digest('hex'),
        });
      }
    }
  }
  walk(absRoot);
  rows.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const digest = createHash('sha256');
  let totalBytes = 0;
  for (const r of rows) {
    totalBytes += r.bytes;
    digest.update(`file:${r.relPath}:${r.bytes}:${r.sha256}\n`);
  }

  return {
    mount_dir: absRoot,
    node_modules_dir: nmDir,
    packages_verified: packagesVerified,
    file_count: rows.length,
    total_bytes: totalBytes,
    native_binary_count: nativeHits.length,
    native_binary_hits: nativeHits,
    has_git_metadata: hasGitMetadata,
    w2_deps_manifest_sha256: digest.digest('hex'),
  };
}

function copyTreeFilesOnly(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  const ents = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of ents) {
    if (ent.name === '.git' || ent.name === '.bin') continue;
    const src = join(srcDir, ent.name);
    const dst = join(dstDir, ent.name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyTreeFilesOnly(src, dst);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      chmodSync(dst, 0o444);
    }
  }
}

export function materializeW2DepsMount(opts: {
  sourceNodeModulesDir: string;
  destDir: string;
  containerMountPath?: string;
  makeReadOnly?: boolean;
}): W2DepsMountReceipt {
  const srcNm = resolve(opts.sourceNodeModulesDir);
  const destRoot = resolve(opts.destDir);
  const containerPath = opts.containerMountPath ?? W2_DEFAULT_CONTAINER_MOUNT_PATH;
  const makeReadOnly = opts.makeReadOnly ?? true;

  if (!existsSync(srcNm)) {
    throw new W2DepsMountError('HE-W2-SOURCE-MISSING', `Source node_modules directory does not exist: ${srcNm}`);
  }

  if (existsSync(destRoot)) {
    try { execFileSync('chmod', ['-R', 'u+w', destRoot], { stdio: 'ignore' }); } catch {}
    rmSync(destRoot, { recursive: true, force: true });
  }
  const destNm = join(destRoot, 'node_modules');
  mkdirSync(destNm, { recursive: true });

  const pkgsToCopy = [
    ...Object.keys(W2_REQUIRED_PINNED_PACKAGES),
    ...Object.keys(W2_ALLOWED_PURE_JS_TRANSITIVE_PACKAGES).filter((p) => existsSync(join(srcNm, p))),
  ];
  for (const pkg of pkgsToCopy) {
    const srcPkg = join(srcNm, pkg);
    if (!existsSync(srcPkg)) {
      throw new W2DepsMountError('HE-W2-PACKAGE-MISSING', `Missing source package "${pkg}" under ${srcNm}`);
    }
    copyTreeFilesOnly(srcPkg, join(destNm, pkg));
  }

  if (makeReadOnly) {
    execFileSync('chmod', ['-R', 'a-w', destRoot], { stdio: 'ignore' });
  }

  const manifest = computeW2DepsManifest(destRoot);
  if (manifest.native_binary_count > 0) {
    throw new W2DepsMountError(
      'HE-W2-NATIVE-BINARY-FORBIDDEN',
      `Forbidden native binary found in W2 mount: ${manifest.native_binary_hits.map((h) => `${h.relPath} (${h.reason})`).join(', ')}`,
    );
  }
  if (manifest.has_git_metadata) {
    throw new W2DepsMountError('HE-W2-GIT-METADATA-FORBIDDEN', 'W2 mount must not contain .git metadata');
  }

  const roCheck = verifyMountIsReadOnly(destRoot);
  if (makeReadOnly && !roCheck.readOnly) {
    throw new W2DepsMountError('HE-W2-MOUNT-NOT-READONLY', roCheck.reason);
  }

  return {
    mount_dir: destRoot,
    node_modules_dir: destNm,
    container_mount_path: containerPath,
    packages_verified: manifest.packages_verified,
    file_count: manifest.file_count,
    total_bytes: manifest.total_bytes,
    native_binary_count: 0,
    read_only: makeReadOnly,
    read_only_verified: roCheck.readOnly,
    w2_deps_manifest_sha256: manifest.w2_deps_manifest_sha256,
  };
}

function isNestedOrEqual(parentPath: string, childPath: string): boolean {
  const p = resolve(parentPath);
  const c = resolve(childPath);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * Builds the validated read-only W2 dependency mount spec for either experimental arm.
 * Identical inputs produce byte-identical specs across Minimal Unaided and Treatment.
 * Fails closed if mount target is inside /workspace, writable, contains native binaries,
 * or mismatches expectedManifestSha256.
 */
export function buildArmW2MountSpec(opts: {
  arm: 'minimal_unaided' | 'shipped_gstack';
  hostMountDir: string;
  containerMountPath?: string;
  workspaceDir?: string;
  expectedManifestSha256: string;
}): W2ArmMountSpec {
  // Note: arm is accepted explicitly for call-site clarity and intentionally produces
  // an identical mount spec for BOTH arms so hidden-check dependencies are 100% symmetric.
  if (opts.arm !== 'minimal_unaided' && opts.arm !== 'shipped_gstack') {
    throw new W2DepsMountError('HE-W2-INVALID-ARM', `Unknown arm: ${String(opts.arm)}`);
  }

  const hostAbs = resolve(opts.hostMountDir);
  const containerAbs = resolve(opts.containerMountPath ?? W2_DEFAULT_CONTAINER_MOUNT_PATH);
  const wsAbs = resolve(opts.workspaceDir ?? '/workspace');

  if (!containerAbs.startsWith('/') || isNestedOrEqual(wsAbs, containerAbs) || isNestedOrEqual(containerAbs, wsAbs)) {
    throw new W2DepsMountError(
      'HE-W2-INSIDE-WORKSPACE',
      `W2 container mount path "${containerAbs}" must stay strictly outside workspace "${wsAbs}"`,
    );
  }
  const realHost = existsSync(hostAbs) ? realpathSync(hostAbs) : hostAbs;
  const realWs = existsSync(wsAbs) ? realpathSync(wsAbs) : wsAbs;
  if (isNestedOrEqual(realWs, realHost) || isNestedOrEqual(realHost, realWs)) {
    throw new W2DepsMountError(
      'HE-W2-INSIDE-WORKSPACE',
      `W2 host mount path "${realHost}" overlaps workspace "${realWs}"`,
    );
  }

  const roCheck = verifyMountIsReadOnly(hostAbs);
  if (!roCheck.readOnly) {
    throw new W2DepsMountError('HE-W2-MOUNT-NOT-READONLY', `W2 mount is writable: ${roCheck.reason}`);
  }

  const manifest = computeW2DepsManifest(hostAbs);
  if (manifest.native_binary_count > 0) {
    throw new W2DepsMountError(
      'HE-W2-NATIVE-BINARY-FORBIDDEN',
      `W2 mount contains ${manifest.native_binary_count} native binary file(s)`,
    );
  }
  if (manifest.w2_deps_manifest_sha256 !== opts.expectedManifestSha256.trim().toLowerCase()) {
    throw new W2DepsMountError(
      'HE-W2-MANIFEST-MISMATCH',
      `W2 mount manifest mismatch: expected ${opts.expectedManifestSha256}, got ${manifest.w2_deps_manifest_sha256}`,
    );
  }

  const nmContainerPath = join(containerAbs, 'node_modules');
  return {
    host_path: realHost,
    container_path: containerAbs,
    node_modules_container_path: nmContainerPath,
    node_path_env: nmContainerPath,
    read_only: true,
    outside_workspace_verified: true,
    native_binary_count: 0,
    packages_verified: manifest.packages_verified,
    w2_deps_manifest_sha256: manifest.w2_deps_manifest_sha256,
  };
}

export function assertW2ArmMountSymmetry(minimalSpec: W2ArmMountSpec, treatmentSpec: W2ArmMountSpec): void {
  const a = JSON.stringify(minimalSpec);
  const b = JSON.stringify(treatmentSpec);
  if (a !== b) {
    throw new W2DepsMountError(
      'HE-W2-ARM-ASYMMETRY',
      `W2 dependency mount specs differ between minimal_unaided and shipped_gstack arms`,
    );
  }
}
