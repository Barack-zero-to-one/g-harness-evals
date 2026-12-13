export function headingToAnchor(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim().replace(/\s+/g, '-');
}

export function buildTocAnchors(headings: string[]): string[] {
  return headings.map((h) => '#' + headingToAnchor(h));
}
