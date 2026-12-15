import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { configSchema, resolveActions } from '../src/config.js';
import type { PulseConfig } from '../src/types.js';

async function readRepoConfig(name: string): Promise<PulseConfig> {
  const text = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
  const parsed = configSchema.safeParse(JSON.parse(text) as unknown);
  expect(parsed.success, name).toBe(true);
  if (!parsed.success) throw new Error('unreachable');
  return parsed.data;
}

describe('self-audit configs', () => {
  it('keeps the cli-startup action identical in the dogfood and CI configs', async () => {
    const dogfood = await readRepoConfig('.pulse.json');
    const self = await readRepoConfig('.pulse-self.json');

    const dogfoodAction = dogfood.actions?.find((action) => action.name === 'cli-startup');
    const selfAction = self.actions?.find((action) => action.name === 'cli-startup');
    expect(dogfoodAction).toBeDefined();
    expect(selfAction).toEqual(dogfoodAction);
  });

  it('resolves the self config to a command action with startup budgets', async () => {
    const self = await readRepoConfig('.pulse-self.json');
    expect(self.urls).toEqual([]);

    const [action] = resolveActions(self);
    expect(action.kind).toBe('command');
    expect(action.command).toBe('node');
    expect(action.args).toEqual(['scripts/cli-bench.mjs']);
    for (const metric of ['versionMs', 'helpMs', 'doctorMs', 'importMs', 'distBytes']) {
      expect(action.budgets[metric], metric).toBeDefined();
      expect(action.budgets[metric].max, metric).toBeGreaterThan(0);
    }
  });
});
