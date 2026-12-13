/**
 * What "New timeline" needs beyond the form (Task §4.2): an id for the file,
 * made from its title and kept ASCII whatever language the title is in.
 */

/**
 * The id of a new file, from its title: "The History of the USA" →
 * "the-history-of-the-usa". Accents are stripped, non-ASCII characters are
 * discarded, and the result is kept within the file's id limit.
 */
export function newDocId(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'timeline'
  );
}
