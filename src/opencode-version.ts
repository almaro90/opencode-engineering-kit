/** Registry ranges intentionally support only the comparator subset OEK declares. */
interface Version { major: number; minor: number; patch: number }
function parse(value: string): Version | undefined {
  const match = value.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : undefined;
}
function compare(left: Version, right: Version): number { return left.major - right.major || left.minor - right.minor || left.patch - right.patch; }
export function supportsOpenCodeVersion(version: string, range: string): boolean {
  const actual = parse(version); if (!actual) return false;
  const comparators = range.split(/\s+/).filter(Boolean);
  return comparators.length > 0 && comparators.every(comparator => {
    const match = comparator.match(/^(>=|>|<=|<|=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/); if (!match) return false;
    const expected = { major: Number(match[2]), minor: Number(match[3] ?? 0), patch: Number(match[4] ?? 0) }; const result = compare(actual, expected);
    return match[1] === ">=" ? result >= 0 : match[1] === ">" ? result > 0 : match[1] === "<=" ? result <= 0 : match[1] === "<" ? result < 0 : result === 0;
  });
}
