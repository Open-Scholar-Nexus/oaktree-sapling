/**
 * {@link peek} reads every command's value flags as one set, so a flag name must take a value in
 * every command or in none: else `peek` could read `release`'s subcommand as a flag's value.
 */
import { describe, it, expect } from 'vitest';
import { OPTIONS, peek } from '../src/args.js';

describe('peek', () => {
  it('a flag takes a value in every command that lists it, or in none', () => {
    const types = new Map<string, Set<string>>();
    for (const options of Object.values(OPTIONS)) {
      for (const [name, { type }] of Object.entries(options)) {
        types.set(name, (types.get(name) ?? new Set()).add(type));
      }
    }
    const mixed = [...types].filter(([, t]) => t.size > 1).map(([name]) => name);
    expect(mixed).toEqual([]);
  });

  it('finds the first word past flags in either spelling', () => {
    expect(peek(['--repo', 'o/x', '--sandbox', 'status']).firstWord).toEqual({
      value: 'status',
      index: 3,
    });
    expect(peek(['--repo=o/x', 'status']).flags.repo).toBe('o/x');
  });
});
