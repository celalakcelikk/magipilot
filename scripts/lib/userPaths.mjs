// Windows home folders in text (the personal-data check of the public export, and its tests). A
// path such as `C:\Users\<name>\…` names the person who made a capture; the only name allowed is
// the placeholder that the fixture sanitiser writes (scripts/lib/cli/sanitize.ts). Both separator
// forms count, mixed ones too (a backslash before `Users` and a slash after it, or the reverse), and
// so does the JSON-escaped form with doubled backslashes.

/** The user name the sanitiser puts in place of a real one. */
export const WINDOWS_USER_PLACEHOLDER = 'USER';

/**
 * Drive, `Users`, then the first word of the user name. The name stops at a separator, a space
 * or a character that no Windows file name holds, so `C:\Users\<name>` (a placeholder in angle
 * brackets) is not a match.
 */
const WINDOWS_HOME = /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\\/:*?"'`<>|\s]+)/gi;

/**
 * The Windows home paths in `text` whose user name is not the placeholder, as written.
 * @param {string} text
 * @returns {string[]}
 */
export function windowsUserPaths(text) {
  const found = [];
  for (const match of text.matchAll(WINDOWS_HOME)) {
    if (match[1] !== WINDOWS_USER_PLACEHOLDER) found.push(match[0]);
  }
  return found;
}
