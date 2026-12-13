function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
  return new RegExp('^' + esc + '$');
}

export function isIgnored(filePath: string, rulesByDir: Record<string, string[]>): boolean {
  const norm = filePath.replace(/^\.\//, '');
  const rootRules = rulesByDir[''] ?? [];
  return rootRules.some((pat) => globToRegExp(pat).test(norm));
}
