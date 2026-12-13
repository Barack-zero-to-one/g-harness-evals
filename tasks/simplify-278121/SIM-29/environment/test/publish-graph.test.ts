import { describe, expect, test } from 'bun:test';
import { computePublishOrder, WORKSPACE_GRAPH } from '../src/publish-graph.ts';
describe('publish graph', () => {
  test('orders core -> runtime -> cli with zero cycles', () => {
    expect(computePublishOrder(WORKSPACE_GRAPH)).toEqual(['core', 'runtime', 'cli']);
  });
});
