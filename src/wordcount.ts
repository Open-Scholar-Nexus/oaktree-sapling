/** Counts the words in a text, with the call `@wordpress/wordcount` takes: `count(text, 'words')`. */

const TAG = /<\/?[a-z][^>]*>/gi;
const COMMENT = /<!--[\s\S]*?-->/g;
const ENTITY = /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi;
const SEPARATOR = /[\s\u2013\u2014]+/u;
const WORD = /[\p{L}\p{N}]/u;

/** The number of words in `text`: runs between whitespace and em or en dashes that hold a letter
 *  or digit, after removing HTML tags, comments and entities. */
export function count(text: string, type: 'words'): number {
  if (type !== 'words') throw new Error(`wordcount: only 'words' is supported, not '${type}'`);
  const plain = text.replace(COMMENT, ' ').replace(TAG, ' ').replace(ENTITY, ' ');
  return plain.split(SEPARATOR).filter((run) => WORD.test(run)).length;
}
