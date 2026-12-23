// The exact values of the keys set in this process's environment, for the scans that check files before they are kept,
// archived or copied. The patterns in those scans cover public key formats; this covers a key of any format, as long as it
// is set on the machine that scans. Callers report a key's name, never its value.

/** Names that hold a key or token. scripts/ubicloud/provider-keys.sh key_patterns uses the same rule. */
const KEY_NAME = /_(?:API_KEY|TOKEN|SECRET)$/;
const MIN_LENGTH = 16;

export type KeyValue = readonly [name: string, value: string];

export function setKeyValues(env: Record<string, string | undefined> = process.env): KeyValue[] {
  return Object.entries(env).flatMap(([name, value]) => (KEY_NAME.test(name) && value && value.length >= MIN_LENGTH ? [[name, value] as const] : []));
}

/** The same values as latin1 text, one character per UTF-8 byte, for scans that read files as latin1. */
export const latin1Values = (values: readonly KeyValue[]): string[] => values.map(([, value]) => Buffer.from(value).toString('latin1'));
