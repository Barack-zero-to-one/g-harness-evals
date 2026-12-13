export const WORKSPACE_GRAPH: Record<string, string[]> = {
  core: ['cli'], // BUG: circular edge back to cli
  runtime: ['core'],
  cli: ['core', 'runtime'],
};

export function computePublishOrder(graph: Record<string, string[]>): string[] {
  return Object.keys(graph);
}
