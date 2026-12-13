export interface ParsedPin {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  build: string | null;
}

export function parseToolchainPin(raw: string): ParsedPin {
  // BUG: rejects prerelease (-fixed) and build metadata (+sha...)
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim());
  if (!m) throw new Error('Invalid toolchain pin: ' + raw);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: null,
    build: null,
  };
}
