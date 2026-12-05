import { describe, it, expect } from 'vitest';
import { count } from '../src/wordcount.js';

describe('count (the word counter the bundle uses for @wordpress/wordcount)', () => {
  it('counts runs between whitespace', () => {
    expect(count('Words to count', 'words')).toBe(3);
    expect(count('  one\n\ntwo\tthree  ', 'words')).toBe(3);
    expect(count('', 'words')).toBe(0);
  });

  it('keeps apostrophes, hyphens and punctuation inside a word', () => {
    expect(count("the engine's well-known tests, again.", 'words')).toBe(5);
  });

  it('splits on em and en dashes', () => {
    expect(count('pages 3\u20135 and this\u2014that', 'words')).toBe(6);
  });

  it('skips runs with no letter or digit', () => {
    expect(count('a - b ... ( ) 42', 'words')).toBe(3);
  });

  it('counts letters outside ASCII', () => {
    expect(count('café naïve 世界', 'words')).toBe(3);
  });

  it('drops HTML tags, comments and entities', () => {
    expect(
      count('<p>One <b>two</b></p><!-- not counted -->&nbsp;three &amp; &#8212;', 'words'),
    ).toBe(3);
  });

  it("refuses a count other than 'words'", () => {
    expect(() => count('x', 'characters' as 'words')).toThrow(/only 'words'/);
  });
});
