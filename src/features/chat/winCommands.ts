// The Windows command reader (docs/plans/phase-5c-windows-tools.md §3): parser data and pure
// functions over command-line text, beside the POSIX reader of `toolInput.ts`. Nothing tells the
// checker which shell runs a command line (F4), so a line is also read the way cmd reads it and the
// way PowerShell reads it, and every reading's verdicts are a union (§3.2): a wrong guess about one
// shell can only add exclusions.
//
// This module imports nothing and touches no disk, network, environment or platform (Z7, A13): it
// only reads the text it is given. `toolInput.ts` calls it only where `sep` is "\\".
//
// Phase 5c step 2 (a): the command words (W2), the recursive forms (W8) and cmd's glued internal
// commands (§3.4.2). Each reading splits a line into simple commands; the first word of each, and
// the words that §3.2 rule 4 names, are its command starts.
//
// Phase 5c step 2 (b): the cmd reading (§3.4.2). Its caret is decoded (W1), its words join the
// union of words that the checker judges (`cmdWords`), its variables are found (`cmdVariable`, W4)
// and its `/x:value` switches are split at the colon (W6).
//
// Phase 5c step 2 (c): the PowerShell reading (§3.4.1). Its curly quotes, here-strings and comments
// are read (W1), its words join the union (`psWords`), with the value of a `-Name:value` parameter
// and the literal part after a variable (W6, W4 (a)); a Unicode dash before a parameter is `-`
// (W6); an unclosed quote or here-string is found (`psUnclosed`, tier U), and so are the variables
// that the POSIX reading does not see (`psVariable`, W4: `$?`, `$^`, `$$` and a splat).
//
// Round 6 (step 2, group a15): cmd's glued external names (§3.4.2: the part before each `/` of a
// command word is a command word too, `cutStarts`), more W8 forms (`xcopy /e`, `erase /s`, `-`
// switches for `findstr` and `where`, switches glued to the end of an argument), and an unclosed
// `"` in the cmd reading (`cmdUnclosed`, tier U).
//
// Group c2 (code inspection 1, WIN5C-INSPECT-001 to 003): PowerShell's Unicode variable names and
// scoped splats (`psVariable`, the literal part after a variable); PowerShell's Unicode whitespace
// as a separator of both readings; CR, LF and CRLF as PowerShell's line terminators (a statement's
// end, a `#` comment's end, a here-string's header and closing line); a `${…}` name may span lines.
//
// Group c3 (code inspection 2, WIN5C-INSPECT-004 and -005; round 7, B1, B2 and B8): cmd removes a
// lone CR (the cmd reading also reads the line joined at it, `cmdJoined`); a drive-relative command
// word also gives its name without the drive (`commandNamesOf`); six more tree walkers with one
// whole `/` switch each (W8: `icacls /t`, `cacls /t`, `takeown /r`, `compact /s`, `cipher /s`,
// `replace /s`).
//
// Phase 5c step 2 (d): interpreters (W3: `interpreterCommand`, `interpreterLine`, tier U) and string
// building in expression context (W5: `psStringBuilding`, tier A).
//
// Phase 5c step 2 (f): path forms (W7: `pathForms`, `providerPath`, the short-name match
// `shortNameMatch`), Windows wildcards (W10: `windowsGlobs`, `cmdDosWildcard`) and the test of a
// path no lookup may take (W12: `networkShaped`); and PowerShell 5.1's alias table for W9 (b)
// (`PS_ALIASES`), so an alias is never a native program.
//
// Phase 5c step 2 (g): folder changes (W11) and session state (W13) for `commandFolders`
// (`windowsFolderTargets`), and the assignment forms of W4 (c) for W4 (b)'s rule
// (`assignsVariable`).

/**
 * The characters that PowerShell or cmd treats as whitespace (§3.2 rule 7, premise P-10): space,
 * tab, line feed, carriage return, VT, FF, NBSP, NEL, U+2028 and U+2029; PowerShell's separators
 * above U+00FF (`char.IsSeparator`: U+1680, U+2000 to U+200A, U+202F, U+205F and U+3000); and
 * U+180E, at which cmd splits too (Z17, group c2).
 */
const WHITESPACE =
  /[ \t\n\r\v\f\u00a0\u0085\u1680\u180e\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

/** A line terminator of the PowerShell reading (§3.4.1): CR or LF (CRLF is a CR, then an LF). */
const PS_LINE_BREAK = /[\r\n]/g;

/** The index of the first CR or LF at or after `from`, or -1 (one scan of the text: rule 8). */
function lineBreakFrom(value: string, from: number): number {
  PS_LINE_BREAK.lastIndex = from;
  return PS_LINE_BREAK.exec(value)?.index ?? -1;
}

/**
 * A place in a simple command where a command word may stand (§3.2 rule 4): the first word, and in
 * the cmd reading also the words after `if`, `else` and `do`, in the PowerShell reading the words
 * after `&`, `.` and the keywords. Its arguments are `glued` (if any) and then `words[from]` on.
 */
export interface CommandStart {
  /** The command word as the reading sees it: a leading `@` dropped, a glued cmd name split off. */
  readonly word: string;
  /** The rest of a glued cmd word after its internal command name (`/s` of `dir/s`), if any. */
  readonly glued?: string;
  /** The index in `words` of the first argument word after this command word. */
  readonly from: number;
  /**
   * A part before a `/` of a cmd command word (§3.4.2, glued external names): `word` is the part's
   * last segment (its W2 basename), `glued` the rest of the word from that `/` on. The cut starts
   * of one word share `from` and come in the order of their `/`, so each later rest is a suffix of
   * the earlier ones.
   */
  readonly cut?: true;
}

/**
 * One simple command of a Windows reading. The command starts index into one word array, so a long
 * chain of `if`, `do` or `.` words costs time and memory linear in the line (rule 8).
 */
export interface SimpleCommand {
  /** The words, redirection handles and targets included (they stay arguments: fail closed). */
  readonly words: readonly string[];
  /**
   * The indices in `words` of the redirection handles (`2` of `2>nul`) and targets (`nul`). A
   * leading one does not hide the command word: the word after it is a start too.
   */
  readonly redirections: ReadonlySet<number>;
  /** Every place a command word may stand, in the order of `from`. */
  readonly starts: readonly CommandStart[];
  /**
   * cmd reading (the argv model): the command's text as cmd hands it to a program, carets removed,
   * quotes kept and redirections removed, which the program's own parser splits (`crtArgv`).
   */
  readonly line?: string;
  /** PowerShell reading (W9): the command follows a single `|` (it has pipeline input). */
  readonly piped?: true;
  /** PowerShell reading (W9): a `(` ends the command after its words (a group or `@(…)` argument). */
  readonly grouped?: true;
  /**
   * PowerShell reading (the argv model): the arguments as PowerShell's parser splits them, without
   * the redirections. A word that starts with a quote ends where that quote closes, and the rest of
   * the word is the next argument (`"s"u"b"` is `s` and `ub`, VM c5/s11); `words` joins them.
   */
  readonly args?: readonly string[];
  /**
   * PowerShell reading (W9): the number of its statement, counted at `;`, a line break, `&&`, `||`
   * and a separating `&` outside every `(…)` and `{…}`, so a pipeline and the groups and blocks
   * inside it share one number. A line break next to a trailing or leading `|` is no boundary.
   */
  readonly statement?: number;
  /**
   * PowerShell reading (W9): the command's text starts with a quote, so it is a string expression
   * statement (§3.4.1), not a command.
   */
  readonly expression?: true;
}

// -------------------------------------------------------------------------------------------------
// W2: command words.
// -------------------------------------------------------------------------------------------------

/** The quotes W2 strips from a command word: `'`, `"` and PowerShell's curly ones (`‘ ’ ‚ ‛ “ ” „`). */
const QUOTES = /["'\u2018-\u201e]/g;

/** The suffixes W2 strips from a command word's basename (one, after trailing dots and spaces). */
const COMMAND_SUFFIX = /\.(?:exe|com|cmd|bat|ps1)$/i;

/**
 * W2: a command word as the Windows readings look it up. Quotes (curly ones too) go; then the
 * basename on "\\" and "/"; a leading `&`, `.` or `@`; trailing dots and spaces; one of the suffixes
 * `.exe`, `.com`, `.cmd`, `.bat` and `.ps1`; trailing dots and spaces again; then the case is
 * folded. So `C:\Windows\System32\findstr.exe`, `FINDSTR`, `.\rg.exe`, `'C:\tools\rg.exe'`, `rg.`
 * and `"rg "` give `findstr` and `rg`.
 */
export function commandWordOf(word: string): string {
  const unquoted = word.replace(QUOTES, '');
  const base = unquoted.split(/[\\/]/).at(-1) ?? '';
  return trimDotsAndSpaces(
    trimDotsAndSpaces(base.replace(/^[&.@]+/, '')).replace(COMMAND_SUFFIX, ''),
  ).toLowerCase();
}

/**
 * W2's names of a command word (round 7, B2): `commandWordOf`, and for a drive-relative word, whose
 * leading drive `X:` (after quotes) is followed by a character that is not `\` or `/`, also the
 * name without the drive, so `C:rg.exe` gives `c:rg` and `rg`, and `C:tree` gives `c:tree` and
 * `tree`. A bare `X:` (W11's folder change) and a drive followed by a separator give one name, as
 * before. The extra name only adds.
 */
export function commandNamesOf(word: string): string[] {
  const name = commandWordOf(word);
  const unquoted = word.replace(QUOTES, '');
  if (!/^[A-Za-z]:[^\\/]/.test(unquoted)) return [name];
  const driveless = commandWordOf(unquoted.slice(2));
  return driveless === name ? [name] : [name, driveless];
}

/**
 * The text without its trailing dots and spaces. A loop, not `/[. ]+$/`: that pattern retries at
 * every dot of a long run that does not end the word, which is quadratic (rule 8).
 */
function trimDotsAndSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || text[end - 1] === ' ')) end--;
  return text.slice(0, end);
}

/**
 * W2's `~digit` rule: a command word whose basename holds a short-name part (`POWERS~1.EXE`) can be
 * any program, so the line is excluded always (tier U).
 */
export function shortNameCommand(word: string): boolean {
  const base = word.replace(QUOTES, '').split(/[\\/]/).at(-1) ?? '';
  return /~\d/.test(base);
}

// -------------------------------------------------------------------------------------------------
// The cmd reading's command words (§3.4.2).
// -------------------------------------------------------------------------------------------------

/**
 * cmd's internal commands (and `findstr` as cmd reads it) whose name cmd ends at the first of
 * `/ \ . ( , ; = + [ ]` (§3.4.2, premise P-13): `dir/s/b` is `dir /s /b`, `cd\ws` is `cd \ws`.
 */
const GLUED_INTERNAL = [
  'cd',
  'chdir',
  'pushd',
  'popd',
  'dir',
  'type',
  'echo',
  'copy',
  'del',
  'md',
  'rd',
  'set',
  'call',
  'for',
  'if',
  'start',
  'findstr',
];
/** The characters at which cmd ends a glued internal command's name (§3.4.2). */
const GLUED_END = /[/\\.(,;=+[\]]/;

/**
 * A cmd command word that starts with an internal command name followed at once by one of
 * `GLUED_END`, split into the name and the rest (the character stays in the rest). Other words are
 * returned as they are.
 */
export function splitGlued(word: string): string[] {
  const lower = word.toLowerCase();
  for (const name of GLUED_INTERNAL) {
    if (lower.startsWith(name) && GLUED_END.test(word.charAt(name.length))) {
      return [word.slice(0, name.length), word.slice(name.length)];
    }
  }
  return [word];
}

/** cmd words after which the next word is a command word (§3.2 rule 4). */
const CMD_THEN_COMMAND = new Set(['else', 'do']);

/**
 * The command starts of a cmd simple command: its first word, with a leading `@` dropped and a
 * glued name split. After `if [/i] [not] <condition>` the condition's length varies, so every later
 * word may be the command word (it only adds command words); after `else`, `do` and a redirection
 * word that is a start, the next word. One pass over the words: each word is read once as a start,
 * so the cost is linear (rule 8).
 */
function cmdStarts(words: readonly string[], redirections: ReadonlySet<number>): CommandStart[] {
  const starts: CommandStart[] = [];
  /** Words marked as a start by the word before them (the first word, after `@`, `else`, `do`). */
  const marked = new Set<number>([0]);
  /** Every word from this index on is a start (after an `if`). */
  let everyFrom = Infinity;
  for (let i = 0; i < words.length; i++) {
    if (i < everyFrom && !marked.has(i)) continue;
    // A redirection before the command word (`2>nul dir`): the next word may be the command word.
    if (redirections.has(i)) marked.add(i + 1);
    const bare = words[i]!.replace(/^@+/, '');
    if (bare === '') {
      marked.add(i + 1);
      continue;
    }
    const [word, glued] = splitGlued(bare) as [string, string?];
    starts.push(glued === undefined ? { word, from: i + 1 } : { word, glued, from: i + 1 });
    if (bare.includes('/')) cutStarts(bare, i + 1, starts);
    const names = commandNamesOf(word);
    if (names.includes('if')) {
      everyFrom = Math.min(everyFrom, i + 1);
      // The rest of a glued `if` (`if/i`) may be the command word too.
      if (glued !== undefined) starts.push({ word: glued, from: i + 1 });
    }
    if (names.some((name) => CMD_THEN_COMMAND.has(name))) marked.add(i + 1);
  }
  return starts;
}

/**
 * Glued external names (§3.4.2, round 6): cmd ends a bare or relative command name at its first
 * `/` (premise P-13, as Z17 measured it), so the part before each `/` of a command word is a
 * command word too, with the rest of the word, from that `/` on, as its first arguments. The part
 * before the first `/` is the measured cut; the parts before later ones are the safe default for
 * the forms the VM did not measure, and a drive-led name's parts are read too, fail closed. A part
 * whose last segment is empty or only dots (`./x`, `../../x`, `a//b`), or that is a bare drive
 * (`C:/…`), gives no word: cmd cannot run the first, and the second would be W11's folder change.
 * Each start's word is the part's last segment, which W2 reads as the whole part's basename, so one
 * pass over the word builds every start and the cost is linear in the word (rule 8).
 */
function cutStarts(word: string, from: number, starts: CommandStart[]): void {
  let segment = 0;
  for (let at = 0; at < word.length; at++) {
    const char = word[at];
    if (char === '\\') segment = at + 1;
    else if (char === '/') {
      const part = word.slice(segment, at);
      const bareDrive = segment === 0 && /^[A-Za-z]:$/.test(part);
      if (!/^\.*$/.test(part) && !bareDrive) {
        starts.push({ word: part, glued: word.slice(at), from, cut: true });
      }
      segment = at + 1;
    }
  }
}

/**
 * The cmd reading's simple commands (§3.4.2): `"…"` quotes (removed, their text kept in the word);
 * outside them the caret `^` escapes the next character, which stays in the word whatever it is
 * (`^>`, `^&`, `^"`, a space), and `^` before a line break (LF or CRLF) joins the next line, whose
 * first character it escapes; inside them `^` is literal. `&`, `&&`, `|`, `||`, newline, `(` and
 * `)` end a command; whitespace, `,`, `;` and `=` separate arguments; `<` and `>` (with `>>` and
 * `>&N`) are redirections: a handle glued before them (the `2` of `2>nul`) and their target stay
 * words and are marked in `redirections`, so neither can hide the command word. A leading `@` is
 * dropped, glued internal commands are split, and the words after `if`, `else` and `do` start
 * commands too. An unclosed `"` runs to the end of its line: cmd reads each line on its own, so a
 * line break ends the quote and the command (`cmdUnclosed` reports it: tier U).
 *
 * With `keepVariables`, an unquoted `%NAME:…%` or `!NAME:…!` (a substring or a replacement) stays
 * whole in its word: cmd expands it before it splits the line, so the `=` of `%X:a=b%` and the `,`
 * of `%X:~0,1%` separate nothing. `cmdWords` reads the line this way too, in addition to the plain
 * reading, only for W4 (a)'s literal parts (it only adds words).
 */
export function cmdCommands(value: string, keepVariables = false): SimpleCommand[] {
  const commands = cmdScan(value, keepVariables).commands;
  const joined = cmdJoined(value);
  return joined === undefined
    ? commands
    : [...commands, ...cmdScan(joined, keepVariables).commands];
}

/**
 * The cmd reading's second form of a line with a lone CR (§3.4.2, round 7, B8): cmd deletes a CR
 * that no LF follows and joins its neighbours (Z17: `type sub\ali<CR>as.txt` reads `alias.txt`),
 * so the line is also read with each such CR removed; a CR before an LF stays part of the line end.
 * Undefined for a line without a lone CR. The reading with the CR as whitespace stays, and the two
 * readings' commands, words, variables and unclosed quotes are a union (only adds).
 */
function cmdJoined(value: string): string | undefined {
  if (!value.includes('\r')) return undefined;
  const joined = value.replace(/\r(?!\n)/g, '');
  return joined === value ? undefined : joined;
}

/**
 * Whether the cmd reading finds a `"` that its line does not close (§3.4.2: tier U, round 6's
 * ruling for group (b)): open at a line break or at the end of the value, in the plain reading.
 * `'` is an ordinary character in cmd, so `echo '"'` is unclosed there.
 */
export function cmdUnclosed(value: string): boolean {
  if (cmdScan(value, false).unclosed) return true;
  // Tier U is the OR of the two readings of a lone CR (B8): joined, `echo ^<CR>"a"` opens a quote.
  const joined = cmdJoined(value);
  return joined !== undefined && cmdScan(joined, false).unclosed;
}

/**
 * W10 (premise P-3): whether the cmd reading finds a `<`, `>` or `"` inside a quoted word, which the
 * Win32 file functions read as DOS wildcards (`type "secrets\k<"` opens `secrets\key`): tier A. In
 * either reading of a lone CR (B8).
 */
export function cmdDosWildcard(value: string): boolean {
  if (cmdScan(value, false).dos) return true;
  const joined = cmdJoined(value);
  return joined !== undefined && cmdScan(joined, false).dos;
}

/**
 * One scan of a line by the cmd reading (`cmdCommands`, `cmdUnclosed`, `cmdDosWildcard`; with
 * `keepEquals`, the padded reading of `cmdEncodedOrStdinScript`, where `=` is part of the word).
 * Each command also gets its `line` (the argv model): what cmd passes to a program, its carets
 * removed, its quotes, separators and whitespace kept, and its redirections (handle, operator and
 * target) removed. With `keepParens`, `(` and `)` end nothing (`cmdArgvLines`: cmd passes them to a
 * program outside a block).
 */
function cmdScan(
  value: string,
  keepVariables: boolean,
  keepEquals = false,
  keepParens = false,
): { commands: SimpleCommand[]; unclosed: boolean; dos: boolean } {
  let unclosed = false;
  /** W10: a `<`, `>` or `"` inside a quoted word (`cmdDosWildcard`). */
  let dos = false;
  /** Where the open quote's text starts. */
  let quoteFrom = 0;
  const out: SimpleCommand[] = [];
  let words: string[] = [];
  let redirections = new Set<number>();
  let word = '';
  let inWord = false;
  let wordQuoted = false;
  let quoted = false;
  /** The next word is a redirection's target. */
  let target = false;
  /** The command's `line` so far, and where the current word starts in it. */
  let line = '';
  let lineFrom = 0;
  /** Adds text of a word to `line`, marking where a new word starts. */
  const toLine = (text: string): void => {
    if (!inWord) lineFrom = line.length;
    line += text;
  };
  /** Ends the word; `handle` marks it as a redirection's handle (`2` of `2>nul`). */
  const endWord = (handle = false): void => {
    if (inWord) {
      if (handle || target) {
        redirections.add(words.length);
        // A redirection's handle and target never reach the program.
        line = line.slice(0, lineFrom);
      }
      if (!handle) target = false;
      words.push(word);
    }
    word = '';
    inWord = false;
    wordQuoted = false;
  };
  const endCommand = (): void => {
    endWord();
    target = false;
    if (words.length > 0) {
      out.push({ words, redirections, starts: cmdStarts(words, redirections), line });
    }
    words = [];
    redirections = new Set();
    line = '';
  };
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (quoted) {
      if (char === '"') {
        quoted = false;
        // `"a""b"`: a `"` inside the quoted word.
        if (value[i + 1] === '"' && i > quoteFrom) dos = true;
      } else if (char === '\n') {
        quoted = false;
        unclosed = true;
        endCommand();
      } else {
        if (char === '<' || char === '>') dos = true;
        word += char;
      }
      if (quoted || char === '"') line += char;
    } else if (keepVariables && (char === '%' || char === '!') && cmdEditedVariableAt(value, i)) {
      // The whole `%NAME:…%` or `!NAME:…!` joins the word (`CMD_EDITED_VARIABLE.lastIndex` is
      // its end).
      toLine(value.slice(i, CMD_EDITED_VARIABLE.lastIndex));
      word += value.slice(i, CMD_EDITED_VARIABLE.lastIndex);
      inWord = true;
      i = CMD_EDITED_VARIABLE.lastIndex - 1;
    } else if (char === '^') {
      // The caret (W1): the next character is literal; a line break after it joins the next line.
      let next = i + 1;
      if (value[next] === '\r' && value[next + 1] === '\n') next++;
      if (value[next] === '\n') next++;
      if (next < value.length) {
        toLine(value[next]!);
        word += value[next];
        inWord = true;
      }
      i = next;
    } else if (char === '"') {
      toLine(char);
      quoted = true;
      quoteFrom = i + 1;
      inWord = true;
      wordQuoted = true;
    } else if (
      char === '&' ||
      char === '|' ||
      char === '\n' ||
      (!keepParens && (char === '(' || char === ')'))
    ) {
      endCommand();
    } else if (char === '<' || char === '>') {
      // A handle (`2>nul`, `1<in`) is the whole unquoted word glued before the operator.
      endWord(inWord && !wordQuoted && /^\d+$/.test(word));
      if (value[i + 1] === '>') i++;
      if (value[i + 1] === '&') {
        i++;
        while (/\d/.test(value[i + 1] ?? '')) i++;
      } else target = true;
    } else if (
      WHITESPACE.test(char) ||
      char === ',' ||
      char === ';' ||
      (char === '=' && !keepEquals)
    ) {
      endWord();
      line += char;
    } else {
      toLine(char);
      word += char;
      inWord = true;
    }
  }
  if (quoted) unclosed = true;
  endCommand();
  return { commands: out, unclosed, dos };
}

/**
 * The padded reading's parts of one word: split at each run of `=` that does not end the word; a
 * run that ends it stays on the last part, as padding. With `parameterEnd`, a run that ends the
 * word is a separator instead when the last part starts like a parameter (`parameterOf`), so
 * `-enc=` gives `-enc`. Empty parts are dropped. One pass: linear (rule 8).
 */
function paddedParts(word: string, parameterEnd = false): string[] {
  const parts: string[] = [];
  let part = '';
  for (let i = 0; i < word.length; i++) {
    if (word[i] !== '=') {
      part += word[i];
      continue;
    }
    let end = i;
    while (word[end] === '=') end++;
    if (end === word.length) {
      if (!parameterEnd || parameterOf(part) === undefined) part += word.slice(i);
      break;
    }
    if (part !== '') parts.push(part);
    part = '';
    i = end - 1;
  }
  if (part !== '') parts.push(part);
  return parts;
}

/**
 * W3 in the cmd reading, with the payload's padding (group (d)'s adversarial check, finding 3).
 * The cmd reading splits arguments at `=` (§3.4.2), so `-enc ZwBj…A=` gives the word `ZwBj…A`,
 * which is no multiple of 4 characters, while cmd passes the whole line, carets removed, to an
 * external program, and a renamed copy of PowerShell reads the payload with its `=`. So the line
 * is read once more: carets removed and split at whitespace, `,` and `;` as in the cmd reading,
 * with each word then split at a run of `=` that does not end it (`-enc=ZwBj…A=` gives `-enc` and
 * `ZwBj…A=`; `foo=bar` gives `foo` and `bar`, as before). A run that ends a word stays on it as
 * padding. A second split reads a run that ends a parameter word as a separator (group (h)'s
 * adversarial check: `-enc= ZwBj…A=` gives the same two arguments as `-enc=ZwBj…A=`), and the
 * line counts when either split does (a payload that starts with `/` keeps its padding in the
 * first). Each reading of a lone CR is read so (B8). Only `encodedOrStdinScript` sees these
 * words, so this only adds. One scan, and two splits per word: linear (rule 8).
 */
export function cmdEncodedOrStdinScript(value: string): boolean {
  const joined = cmdJoined(value);
  for (const line of joined === undefined ? [value] : [value, joined]) {
    for (const { words } of cmdScan(line, false, true).commands) {
      if (encodedOrStdinScript(words.flatMap((word) => paddedParts(word)))) return true;
      if (encodedOrStdinScript(words.flatMap((word) => paddedParts(word, true)))) return true;
    }
  }
  return false;
}

// -------------------------------------------------------------------------------------------------
// The cmd reading's words, variables and switches (§3.4.2; W1, W4, W6).
// -------------------------------------------------------------------------------------------------

/**
 * cmd's variable forms (§3.4.2, W4): `%NAME%` (with `%NAME:~…%` and `%NAME:a=b%`), `!NAME!`, and
 * the single forms: `%~dp0` and `%%~nxI` (`~`, then the modifier letters `fdpnxsatz` and an optional
 * `$NAME:`, then a digit or a `for` variable's letter), `%1`, `%*`, `%%a` and `%a` (a lone `%~` too,
 * as before). The text is never expanded (rule 5): a variable stands for anything. Each alternative
 * starts at a `%` or `!` and scans to the next one or to a line break at most (the modifier letters
 * stop at the first other character), so a match costs time linear in the text (rule 8).
 */
const CMD_VARIABLE =
  /%[^%\n]+%|![^!\n]+!|%%?~[fdpnxsatz]*(?:\$[^:%\n]+:)?[0-9A-Za-z*]|%%?[A-Za-z0-9*~]/gi;

/**
 * `CMD_VARIABLE` with each single form at its shortest (`%~` alone, without modifier letters), for
 * W4 (a)'s literal parts only: a `%~` that is not followed by a modifier reading is a variable too.
 */
const CMD_VARIABLE_SHORT = /%[^%\n]+%|![^!\n]+!|%%?[A-Za-z0-9*~]/g;

/**
 * `CMD_VARIABLE` with the tilde, digit and `%*` single forms (and a lone `%~`) tried before
 * `%NAME%`, for W4 (a)'s literal parts only: in a batch file `%~dp0%X%` and `%1%X%` are two
 * variables each, not `%~dp0%` or `%1%` and then the text `X%`. The `for` variable's letter form
 * (`%a`) stays after `%NAME%`, so `%X%` is still one variable. Each alternative scans as in
 * `CMD_VARIABLE`, so a match costs time linear in the text (rule 8).
 */
const CMD_VARIABLE_SINGLE_FIRST =
  /%%?~[fdpnxsatz]*(?:\$[^:%\n]+:)?[0-9A-Za-z*]|%%?[0-9*~]|%[^%\n]+%|![^!\n]+!|%%?[A-Za-z]/gi;

/** cmd's modifier letters after `%~` (`%~dp0`). */
const CMD_MODIFIER = /^[fdpnxsatz]$/i;

/** At most this many ends of a `%~` form are tried, one per modifier letter (W4 (a)). */
const MAX_TILDE_ENDS = 9;

/**
 * A `%NAME:…%` or `!NAME:…!` (a substring or a replacement) that starts at `lastIndex` (sticky).
 * The name part stops at the first `:`, `%` (or `!`) or line break, the rest at the closing `%`
 * (or `!`) or a line break, so a try costs time up to the next `%` (or `!`) or line break (rule 8).
 */
const CMD_EDITED_VARIABLE = /%[^%\n:]*:[^%\n]*%|![^!\n:]*:[^!\n]*!/y;

/** Whether a `%NAME:…%` or `!NAME:…!` starts at `index`; on true, `lastIndex` is its end. */
function cmdEditedVariableAt(value: string, index: number): boolean {
  CMD_EDITED_VARIABLE.lastIndex = index;
  return CMD_EDITED_VARIABLE.test(value);
}

/** Whether a text holds one of cmd's variable forms (W4: tier C, as a variable on POSIX). */
export function cmdVariable(text: string): boolean {
  CMD_VARIABLE.lastIndex = 0;
  if (CMD_VARIABLE.test(text)) return true;
  // The joined reading of a lone CR too (B8): `%<CR>1` is `%1`.
  const joined = cmdJoined(text);
  CMD_VARIABLE.lastIndex = 0;
  return joined !== undefined && CMD_VARIABLE.test(joined);
}

/**
 * W4 (a): the literal parts of a word after its last cmd variable, without leading `\` and `/`
 * (`%USERPROFILE%\.env` gives `.env`); none when the word has no variable or nothing after it. A
 * last `%~` form whose `for` variable's letter could also be a modifier letter (`%~nxa…`) has more
 * than one end, so the part after each possible end is given (at most `MAX_TILDE_ENDS`), and so is
 * the part after the last variable of `CMD_VARIABLE_SHORT` (a lone `%~`), and the part after the
 * last variable of `CMD_VARIABLE_SINGLE_FIRST` (`.env` of `%~dp0%X%.env` and of `%1%X%.env`). So
 * the parts given are always a superset of each of these readings'.
 */
function literalTails(word: string): string[] {
  const last = lastMatch(CMD_VARIABLE, word);
  if (last === undefined) return [];
  const ends = new Set<number>();
  addVariableEnds(word, last, ends);
  // A lone `%~` (or `%%~`) is a variable too: the reading that takes each single form at its
  // shortest keeps the part right after it (`secrets\key` of `%~secrets\key`).
  const short = lastMatch(CMD_VARIABLE_SHORT, word);
  if (short !== undefined) ends.add(short.index + short[0].length);
  // A single form before a `%NAME%` (`%~dp0%X%`, `%1%X%`): the batch reading ends the single form
  // first, so the last variable is the `%NAME%` and the part after it is literal.
  const single = lastMatch(CMD_VARIABLE_SINGLE_FIRST, word);
  if (single !== undefined) addVariableEnds(word, single, ends);
  const tails: string[] = [];
  for (const at of ends) {
    let start = at;
    while (word[start] === '\\' || word[start] === '/') start++;
    if (start < word.length) tails.push(word.slice(start));
  }
  return tails;
}

/**
 * Adds the end of a variable match to `ends`. A `%~` form whose `for` variable's letter could also
 * be a modifier letter (`%~nxa…`) has more than one end: every earlier modifier letter may be the
 * last one, so each such end is added too (at most `MAX_TILDE_ENDS` per match).
 */
function addVariableEnds(word: string, match: RegExpExecArray, ends: Set<number>): void {
  const end = match.index + match[0].length;
  ends.add(end);
  const tilde = match[0].indexOf('~');
  if (tilde >= 0 && match[0][0] === '%' && match[0].at(-1) !== '%' && !match[0].includes('$')) {
    // `%~` + modifier letters + one letter: every earlier modifier letter may be the last one.
    const first = match.index + tilde + 1;
    let tried = 1;
    for (let at = end - 1; at > first && tried < MAX_TILDE_ENDS; at--, tried++) {
      if (!CMD_MODIFIER.test(word[at - 1]!)) break;
      ends.add(at);
    }
  }
}

/** The last match of a global pattern in a text, or undefined. */
function lastMatch(pattern: RegExp, text: string): RegExpExecArray | undefined {
  let last: RegExpExecArray | undefined;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) last = match;
  return last;
}

/**
 * W6: the value of a `/x:value` switch, split at its first colon (`.env` of `/g:.env`, and of a
 * cluster such as `/i/g:.env`), or undefined.
 */
function switchValue(word: string): string | undefined {
  if (!word.startsWith('/')) return undefined;
  const colon = word.indexOf(':');
  return colon > 1 && colon < word.length - 1 ? word.slice(colon + 1) : undefined;
}

/** What separates cmd's arguments (§3.4.2): whitespace, `,`, `;` and `=`. */
const CMD_SEPARATOR = new RegExp(`(?:${WHITESPACE.source}|[,;=])+`);
/** A run of cmd's argument separators at the start of a text. */
const CMD_SEPARATOR_START = new RegExp(`^${CMD_SEPARATOR.source}`);
/** The same with `+`, which joins `copy`'s operands (`copy a+b con` reads and prints both). */
const CMD_OPERAND = new RegExp(`(?:${WHITESPACE.source}|[,;=+])+`);

/**
 * The cmd reading's words, for the union of words that the checker judges (§3.2 rule 1): each word
 * of each simple command, its caret decoded (`.e^nv` gives `.env`), and these extra forms, which
 * only add words:
 * - a word with a caret-escaped `"` also without it, and a word with a caret-escaped separator
 *   also split at it: the command that receives it may read it either way (`type`'s own parser
 *   splits `sub\alias.txt x` again);
 * - the rest of a glued internal command (`.env` of `type.env`, premise P-13), with the same extra
 *   forms as a word (`.env` of `findstr/g:.env`);
 * - the rest of a command word from its first cut (§3.4.2, glued external names), with the same
 *   extra forms, and the switch value of each of its `/` parts (`.env` of `findstr.exe/g:.env`);
 * - the value of a `/x:value` switch, split at its first colon (W6: `.env` of `/g:.env`);
 * - the literal part after a word's last variable (W4 (a)), in the plain reading and in the reading
 *   that keeps `%NAME:…%` and `!NAME:…!` whole (`.env` of `%X:a=b%.env`).
 */
export function cmdWords(value: string): string[] {
  const out: string[] = [];
  const addForms = (word: string): void => {
    out.push(word);
    const unquoted = word.replace(/"/g, '');
    if (unquoted !== word) out.push(unquoted);
    const parts = unquoted.split(CMD_SEPARATOR);
    if (parts.length > 1) for (const part of parts) if (part !== '') out.push(part);
    if (unquoted.includes('+')) {
      for (const part of unquoted.split(CMD_OPERAND)) if (part !== '') out.push(part);
    }
    const switched = switchValue(word);
    if (switched !== undefined) out.push(switched);
    out.push(...literalTails(word));
  };
  for (const { words, starts } of cmdCommands(value)) {
    /** The command words whose cut rests are read (by `from`): once each, so it stays linear. */
    const cutRead = new Set<number>();
    for (const { glued, cut, from } of starts) {
      if (glued === undefined) continue;
      if (cut === undefined) addForms(glued);
      else if (!cutRead.has(from)) {
        // The longest cut rest of the word, and the switch value of each of its `/` parts (W6:
        // `.env` of `findstr.exe/g:.env`): every later cut rest is a suffix of it.
        cutRead.add(from);
        addForms(glued);
        for (const part of glued.split('/')) {
          const switched = switchValue('/' + part);
          if (switched !== undefined) out.push(switched);
        }
      }
    }
    for (const word of words) addForms(word);
  }
  // W4 (a) once more, where cmd expands a substring or a replacement before it splits the line.
  if (value.includes(':')) {
    for (const { words } of cmdCommands(value, true)) {
      for (const word of words) out.push(...literalTails(word));
    }
  }
  return out;
}

// -------------------------------------------------------------------------------------------------
// The PowerShell reading's command words (§3.4.1).
// -------------------------------------------------------------------------------------------------

/**
 * PowerShell words after which the next word is a command word (§3.2 rule 4); `if (…)`, `foreach
 * (…)`, `while (…)` and the blocks are covered by `(`, `)`, `{` and `}`, which start a command.
 */
const PS_THEN_COMMAND = new Set([
  '&',
  '.',
  'else',
  'elseif',
  'try',
  'catch',
  'finally',
  '%',
  'foreach-object',
  '?',
  'where-object',
]);

/**
 * The command starts of a PowerShell simple command: its first word, and the word after each call
 * operator, keyword or redirection word that starts the command (a loop, linear in the words: rule
 * 8).
 */
function psStarts(words: readonly string[], redirections: ReadonlySet<number>): CommandStart[] {
  const starts: CommandStart[] = [];
  for (let i = 0; i < words.length; i++) {
    starts.push({ word: words[i]!, from: i + 1 });
    if (!redirections.has(i) && !PS_THEN_COMMAND.has(words[i]!.toLowerCase())) break;
  }
  return starts;
}

/** PowerShell's single quotes (premise P-1): `'` and the curly `‘ ’ ‚ ‛`, any of them closing any. */
const PS_SINGLE = /['\u2018\u2019\u201a\u201b]/;
/** PowerShell's double quotes (premise P-1): `"` and the curly `“ ” „`, any of them closing any. */
const PS_DOUBLE = /["\u201c\u201d\u201e]/;
/** The dashes PowerShell reads as `-` before a parameter name (premise P-2): U+2013 to U+2015. */
const PS_DASH = /[\u2013\u2014\u2015]/;
/** The first character of a string expression statement (W9): a quote, curly ones included. */
const PS_QUOTE_START = /["'\u2018-\u201e]/;
/** The text where the full PowerShell reading may differ from the plain one (`psScan`). */
const PS_FULL_ONLY = /[\u2018-\u201e#]|@['"]/;

/** One scan of a line by the PowerShell reading (`psScan`). */
interface PsScan {
  readonly commands: SimpleCommand[];
  /** A quote, a here-string or a `<# … #>` comment is not closed (§3.4.1: tier U). */
  readonly unclosed: boolean;
  /** A bare argument word that is wholly `@name`, a splat (§3.4.1: a variable, W4). */
  readonly splat: boolean;
  /** The text of the comments, whose words are read too (§3.4.1: never dropped). */
  readonly comments: readonly string[];
}

/**
 * The PowerShell reading's simple commands (§3.4.1), in two scans whose commands are a union (only
 * adds, §3.2): the full reading of `psScan`, and the plain one of group (a) (only `'` and `"`
 * quotes, no here-strings and no comments), which is scanned only when the line holds a character
 * that the two read differently.
 */
export function psCommands(value: string): SimpleCommand[] {
  const full = psScan(value, true).commands;
  return PS_FULL_ONLY.test(value) ? [...full, ...psScan(value, false).commands] : full;
}

/**
 * The PowerShell reading's words, for the union of words that the checker judges (§3.2 rule 1):
 * each word of each simple command of `psCommands` (quotes removed, a Unicode dash before a
 * parameter read as `-`, a here-string's text as one word), and these extra forms, which only add
 * words:
 * - a word that holds whitespace (a quoted word, a here-string) also split at it;
 * - the value of a `-Name:value` parameter, split at the first colon after the name (W6: `.env` of
 *   `-Path:.env`, whatever the name, so a unique prefix or an alias counts too);
 * - the literal part after a word's last variable (W4 (a): `.env` of `$HOME\.env`), also in the
 *   braced scan, where a bare `${…}` is part of its word (`sub\alias.txt` of `${X}\sub\alias.txt`);
 * - the words of the comments.
 */
export function psWords(value: string): string[] {
  const out: string[] = [];
  const addForms = (word: string): void => {
    out.push(word);
    const parts = word.split(WHITESPACE_RUN);
    if (parts.length > 1) for (const part of parts) if (part !== '') out.push(part);
    const parameter = PS_PARAMETER_VALUE.exec(word);
    if (parameter !== null) out.push(parameter[1]!);
    out.push(...psLiteralTails(word));
  };
  for (const { words } of psCommands(value)) for (const word of words) addForms(word);
  // W4 (a) once more, with a bare `${…}` read as part of its word (`sub\alias.txt` of
  // `${X}\sub\alias.txt`), for the literal parts only.
  if (value.includes('${')) {
    for (const { words } of psScan(value, true, true).commands) {
      for (const word of words) out.push(...psLiteralTails(word));
    }
  }
  for (const comment of psScan(value, true).comments) {
    for (const part of comment.split(WHITESPACE_RUN)) if (part !== '') out.push(part);
  }
  return out;
}

/** A run of the Windows readings' whitespace (§3.2 rule 7). */
const WHITESPACE_RUN = new RegExp(`${WHITESPACE.source}+`);

/** A `-Name:value` parameter word (W6): its value after the first colon that follows the name. */
const PS_PARAMETER_VALUE = /^-+[^\s:-][^:]*:(.+)$/s;

/**
 * PowerShell's variable forms other than `${…}`, for W4 (a)'s literal part, as group (c) read them
 * (ASCII names): `$name` with an optional scope or drive (`$env:X`, `$global:X`), and the automatic
 * `$?`, `$^` and `$$`. Sticky: tried at one `$` only (`lastVariableEnd`).
 */
const PS_ASCII_VARIABLE_AT = /\$(?:\w+:)?\w+|\$[?^$]/y;

/**
 * A character of a PowerShell variable name (§3.4.1, WIN5C-INSPECT-001): a Unicode letter of the
 * classes Lu, Ll, Lt, Lm and Lo, a digit of Nd, `_` and `?` (Z17, group c2: `$é`, `$ж`, `$名` and
 * `$ʰ` are variables, `${X?}` is `$X?`, and a combining mark ends the name).
 */
const PS_NAME = String.raw`[\p{Lu}\p{Ll}\p{Lt}\p{Lm}\p{Lo}\p{Nd}_?]`;

/**
 * `PS_ASCII_VARIABLE_AT` with PowerShell's own name characters: `$name` with an optional scope or
 * drive, and the automatic `$^` and `$$` (`$?` is a name). Sticky: tried at one `$` only.
 */
const PS_VARIABLE_AT = new RegExp(String.raw`\$(?:${PS_NAME}+:)?${PS_NAME}+|\$[\^$]`, 'uy');

/** A splat (§3.4.1, W4): `@`, an optional scope or drive (`@global:p`, `@env:p`), then a name. */
const PS_SPLAT = new RegExp(String.raw`^@(?:${PS_NAME}+:)?${PS_NAME}+$`, 'u');

/**
 * Where a line holds a PowerShell variable that the POSIX reading's pattern (ASCII `\w`) does not
 * see: the automatic `$?`, `$^` and `$$`, and a name (after an optional scope or drive) that holds a
 * name character outside ASCII (`$é`, `$aé`, `$é:x`). A try at a `$` scans the name after it, so a
 * test costs time linear in the line (rule 8).
 */
const PS_OTHER_VARIABLE = new RegExp(
  String.raw`\$[?^$]|\$(?:${PS_NAME}+:)?[\w?]*(?![\x00-\x7f])${PS_NAME}`,
  'u',
);

/**
 * W4 (a): the literal parts of a word after its last PowerShell variable, without leading `\` and
 * `/` (`$HOME\.env` gives `.env`, `${X}secrets\key` gives `secrets\key`, `$é\.env` gives `.env`);
 * none when the word has no variable or nothing after it. Two readings, whose parts are a union:
 * group (c)'s (ASCII names, a `${…}` closed on its line) and PowerShell's own (Unicode names and
 * `?`, a `${…}` across lines, Z17), so a name whose end the two read differently (`$X?…`, `$aé…`,
 * `${A<LF>B}`) gives the part after each end. A bare `${…}` reaches it whole only from `psScan`'s
 * braced scan (the plain scans end the command at its `{` and `}`); a quoted one from any scan.
 */
function psLiteralTails(word: string): string[] {
  if (!word.includes('$')) return [];
  const tails: string[] = [];
  for (const [nameAt, lineBound] of [
    [PS_ASCII_VARIABLE_AT, true],
    [PS_VARIABLE_AT, false],
  ] as const) {
    let start = lastVariableEnd(word, nameAt, lineBound);
    if (start < 0) continue;
    while (word[start] === '\\' || word[start] === '/') start++;
    if (start < word.length) tails.push(word.slice(start));
  }
  return tails;
}

/**
 * The end of the last PowerShell variable of a word, or -1, read left to right as a global match
 * would read it: at each `$`, a `${…}` up to the next `}` (with `lineBound`, only when no LF comes
 * first), else the sticky `nameAt`; after a variable the scan goes on at its end. The next `}` and
 * the next LF are found once and reused while they are still ahead, so the scan is linear in the
 * word (rule 8), however many `${` stay open.
 */
function lastVariableEnd(word: string, nameAt: RegExp, lineBound: boolean): number {
  let last = -1;
  let nextClose = -2;
  let nextLine = -2;
  for (let at = word.indexOf('$'); at >= 0; at = word.indexOf('$', at)) {
    if (word[at + 1] === '{') {
      if (nextClose !== -1 && nextClose < at + 2) nextClose = word.indexOf('}', at + 2);
      if (lineBound && nextLine !== -1 && nextLine < at + 2) nextLine = word.indexOf('\n', at + 2);
      if (nextClose >= 0 && !(lineBound && nextLine >= 0 && nextLine < nextClose)) {
        last = at = nextClose + 1;
        continue;
      }
    } else {
      nameAt.lastIndex = at;
      if (nameAt.test(word)) {
        last = at = nameAt.lastIndex;
        continue;
      }
    }
    at++;
  }
  return last;
}

/** Whether the PowerShell reading finds a quote, a here-string or a block comment not closed (U). */
export function psUnclosed(value: string): boolean {
  return psScan(value, true).unclosed;
}

/**
 * Whether a line holds one of PowerShell's variable forms that the POSIX reading's variable pattern
 * does not see (W4, WIN5C-001, WIN5C-INSPECT-001: tier C): the automatic `$?`, `$^` and `$$`, and a
 * name with Unicode letters (`$é`), anywhere; and a splat, a bare argument word that is wholly
 * `@name`, with an optional scope or drive (`gc @p`, `gc @global:p`, `gc @é`). `@` inside a word
 * (`lodash@4`, `@types/node`) or before the command word (cmd's `@echo off`) is no splat.
 */
export function psVariable(value: string): boolean {
  return PS_OTHER_VARIABLE.test(value) || psScan(value, true).splat;
}

/**
 * One scan of the PowerShell reading. Both scans read `'…'` (with `''`) and `"…"` (with `""`)
 * quotes, removed and joined with the bare parts next to them; `;`, `|`, `&&`, `||`, newline, `(`,
 * `)`, `{` and `}` end a command; a lone `&` is the call operator at the start of a command and a
 * separator after it; `<` and `>` (with `>>`, `2>`, `*>` and `>&N`) are redirections: a handle
 * glued before them and their target stay words and are marked in `redirections`, so neither can
 * hide the command word. The words after `&`, `.` and the keywords of §3.2 rule 4 start commands
 * too. A Unicode dash that starts a bare word is read as `-` (premise P-2). A quote runs on across
 * line breaks, as in PowerShell.
 *
 * The full scan (`full`) adds the rest of §3.4.1's quoting: the curly quotes, any single one
 * closing any single one and any double one any double one; here-strings (`@'` or `@"` at the start
 * of a word, then the end of the line, up to a line that starts with the matching closing quote and
 * `@`), whose text is one word; and comments, `#` at the start of a word to the end of the line and
 * `<# … #>`, whose text is no command and opens no quote (`comments`). It also reports what is not
 * closed and whether an argument is a splat.
 *
 * The braced scan (`braced`), for W4 (a)'s literal parts only, also reads a bare `${…}` that closes
 * on its line as part of the word (`${X}\sub\alias.txt` is one word, as PowerShell reads it),
 * instead of ending the command at its `{` and `}`.
 */
function psScan(value: string, full: boolean, braced = false): PsScan {
  const out: SimpleCommand[] = [];
  const comments: string[] = [];
  let splat = false;
  let words: string[] = [];
  let redirections = new Set<number>();
  let word = '';
  let inWord = false;
  let wordQuoted = false;
  let quote: 'single' | 'double' | undefined;
  /** Inside a here-string of this kind. */
  let here: 'single' | 'double' | undefined;
  let unclosed = false;
  /** The next word is a redirection's target. */
  let target = false;
  /**
   * The argument split (`args`): where the word's current argument starts, whether it started with
   * a quote, and the word's cuts (the end of each argument that started with a quote).
   */
  let args: string[] = [];
  let pieceFrom = 0;
  let pieceQuoted = false;
  let cuts: number[] = [];
  const single = full ? PS_SINGLE : /'/;
  const double = full ? PS_DOUBLE : /"/;
  /**
   * The braced scan's next `}` at or after a position, found once and reused while it is still
   * ahead (-1: none), so the scan stays linear in the line (rule 8).
   */
  let nextBrace = -2;
  /** Ends the word; `handle` marks it as a redirection's handle (`2` of `2>nul`). */
  const endWord = (handle = false): void => {
    if (inWord) {
      if (handle || target) redirections.add(words.length);
      if (!handle) target = false;
      if (!wordQuoted && words.length > 0 && word[0] === '@' && PS_SPLAT.test(word)) splat = true;
      if (!handle && !redirections.has(words.length)) {
        let from = 0;
        for (const cut of cuts) {
          args.push(word.slice(from, cut));
          from = cut;
        }
        if (from < word.length || cuts.length === 0) args.push(word.slice(from));
      }
      words.push(word);
    }
    word = '';
    inWord = false;
    wordQuoted = false;
    pieceFrom = 0;
    pieceQuoted = false;
    cuts = [];
  };
  /**
   * W9: the next command follows a single `|`; the open `(` and `{`; the statement's number, and
   * whether the next command starts a new statement; where the command's text starts.
   */
  let piped = false;
  let depth = 0;
  let statement = 0;
  let boundary = false;
  let commandFrom = 0;
  /**
   * Ends the command at the separator `end` (none at the end of the line); the next command's text
   * starts at `next`. A line break after a trailing `|` (blank lines and a comment's end included)
   * and before a leading `|` (PowerShell 7) continues the pipeline.
   */
  const endCommand = (end?: string, next = value.length): void => {
    endWord();
    target = false;
    const empty = words.length === 0;
    if (!empty) {
      if (boundary) statement++;
      boundary = false;
      // Its text's first character, after whitespace (a scan within the command: linear, rule 8).
      while (commandFrom < value.length && WHITESPACE.test(value[commandFrom]!)) commandFrom++;
      out.push({
        words,
        redirections,
        starts: psStarts(words, redirections),
        ...(piped ? { piped: true as const } : {}),
        ...(end === '(' ? { grouped: true as const } : {}),
        args,
        statement,
        ...(PS_QUOTE_START.test(value[commandFrom] ?? '') ? { expression: true as const } : {}),
      });
    }
    words = [];
    redirections = new Set();
    args = [];
    commandFrom = next;
    const lineBreak = end === '\n' || end === '\r';
    if (end === '|') {
      // A leading `|` joins the line before it.
      if (empty) boundary = false;
      piped = true;
      return;
    }
    if (lineBreak && empty && piped) return;
    piped = false;
    if (end === '(' || end === '{') depth++;
    else if (end === ')' || end === '}') depth = Math.max(0, depth - 1);
    else if (end !== undefined && depth === 0) boundary = true;
  };
  /**
   * The index of the `}` that closes a `${` whose name starts at `from`, or -1. The name may span
   * lines (Z17, group c2: `${A<LF>B}` and `${A<CR>B}` are variables).
   */
  const bracedEnd = (from: number): number => {
    if (nextBrace !== -1 && nextBrace < from) nextBrace = value.indexOf('}', from);
    return nextBrace;
  };
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (here !== undefined) {
      // A here-string ends at a line that starts with its closing quote and `@` (after CR or LF).
      const closing = here === 'single' ? single : double;
      const lineEnd = char === '\n' || char === '\r';
      if (lineEnd && closing.test(value[i + 1] ?? '') && value[i + 2] === '@') {
        here = undefined;
        i += 2;
      } else word += char;
    } else if (quote !== undefined) {
      const closing = quote === 'single' ? single : double;
      if (closing.test(char) && closing.test(value[i + 1] ?? '')) {
        word += value[i + 1];
        i++;
      } else if (closing.test(char)) {
        quote = undefined;
        if (pieceQuoted) {
          cuts.push(word.length);
          pieceFrom = word.length;
          pieceQuoted = false;
        }
      } else word += char;
    } else if (full && !inWord && char === '#') {
      // A comment, to the end of the line (CR or LF): its words are read, it runs nothing.
      const end = lineBreakFrom(value, i);
      comments.push(value.slice(i + 1, end < 0 ? value.length : end));
      i = (end < 0 ? value.length : end) - 1;
    } else if (full && char === '<' && value[i + 1] === '#') {
      endWord();
      const end = value.indexOf('#>', i + 2);
      if (end < 0) unclosed = true;
      comments.push(value.slice(i + 2, end < 0 ? value.length : end));
      i = end < 0 ? value.length : end + 1;
    } else if (full && !inWord && char === '@' && hereStringAt(value, i + 1)) {
      // A here-string: its text, from the next line on, is one word.
      here = PS_SINGLE.test(value[i + 1]!) ? 'single' : 'double';
      inWord = true;
      wordQuoted = true;
      // The line break after the header is read next, so that an empty here-string closes too.
      i = lineBreakFrom(value, i) - 1;
    } else if (single.test(char) || double.test(char)) {
      quote = single.test(char) ? 'single' : 'double';
      pieceQuoted = word.length === pieceFrom;
      inWord = true;
      wordQuoted = true;
    } else if (!inWord && PS_DASH.test(char)) {
      word += '-';
      inWord = true;
    } else if (char === '&') {
      if (value[i + 1] === '&') {
        i++;
        endCommand('&&', i + 1);
      } else if (words.length === 0 && !inWord) {
        // The call operator: the next word is the command word.
        words.push('&');
      } else endCommand('&', i + 1);
    } else if (braced && char === '$' && value[i + 1] === '{' && bracedEnd(i + 2) >= 0) {
      // `${…}`: the braced variable is part of the word.
      const close = bracedEnd(i + 2);
      word += value.slice(i, close + 1);
      inWord = true;
      i = close;
    } else if (
      char === ';' ||
      char === '|' ||
      char === '\n' ||
      char === '\r' ||
      /[(){}]/.test(char)
    ) {
      // `||` is one separator (W9: what follows it has no pipeline input).
      if (char === '|' && value[i + 1] === '|') {
        i++;
        endCommand('||', i + 1);
      } else endCommand(char, i + 1);
    } else if (char === '<' || char === '>') {
      // A stream handle (`2>nul`, `*>nul`) is the whole unquoted word glued before the operator.
      endWord(inWord && !wordQuoted && /^(?:\d+|\*)$/.test(word));
      if (value[i + 1] === '>') i++;
      if (value[i + 1] === '&') {
        i++;
        while (/\d/.test(value[i + 1] ?? '')) i++;
      } else target = true;
    } else if (WHITESPACE.test(char)) {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote !== undefined || here !== undefined) unclosed = true;
  endCommand();
  return { commands: out, unclosed, splat, comments };
}

/**
 * Whether a here-string header's quote stands at `index`: `'` or `"` (any curly form too), then
 * only spaces and tabs to the end of the line (CR, LF or CRLF).
 */
function hereStringAt(value: string, index: number): boolean {
  if (!PS_SINGLE.test(value[index] ?? '') && !PS_DOUBLE.test(value[index] ?? '')) return false;
  let at = index + 1;
  while (value[at] === ' ' || value[at] === '\t') at++;
  return value[at] === '\r' || value[at] === '\n';
}

/** Every simple command of the Windows readings (cmd and PowerShell), for the command-level rules. */
export function windowsCommands(value: string): SimpleCommand[] {
  return [...cmdCommands(value), ...psCommands(value)];
}

// -------------------------------------------------------------------------------------------------
// W3: interpreters (tier U).
// -------------------------------------------------------------------------------------------------

/**
 * W3's names that are not English words: they match anywhere in the Windows readings, as a command
 * word (by its W2 names) and as any other whole word (`interpreterWord`), as the POSIX reading
 * already does for its own interpreters. Each runs, or hands to another program, a command line
 * or script that the reader never sees.
 */
const INTERPRETER_ANYWHERE = new Set([
  'powershell',
  'pwsh',
  'powershell_ise',
  'cmd',
  'wsl',
  'mshta',
  'rundll32',
  'regsvr32',
  'wscript',
  'cscript',
  'conhost',
  'forfiles',
  'iex',
  'invoke-expression',
  'icm',
  'invoke-command',
  'saps',
  'start-process',
  'sajb',
  'start-job',
  'add-type',
  'invoke-item',
  'ii',
  'start-threadjob',
  'invoke-cimmethod',
  'invoke-wmimethod',
  'iwmi',
  'schtasks',
  'runas',
  'msiexec',
  'bitsadmin',
  'certutil',
  'wt',
]);

/** W3's English words: they match only as a command word (§3.2 rule 4), so `npm start` is kept. */
const INTERPRETER_COMMAND = new Set(['start', 'for', 'call', 'bash', 'sh', 'explorer']);

/**
 * W3, by a W2 name of a command word: one of the names that match anywhere, or, at a command word,
 * one of the English ones. (The POSIX reading's interpreters are looked up by the caller.)
 */
export function interpreterName(name: string): boolean {
  return INTERPRETER_ANYWHERE.has(name) || INTERPRETER_COMMAND.has(name);
}

/**
 * W3 for a word that is not a command word: the whole word, its quotes gone, without trailing dots
 * and spaces and one W2 suffix (`.exe`, …), case folded, is a name that matches anywhere. Its
 * basename is not taken, so `go build ./cmd/server` stays kept (K37); `dir cmd` is a cost (X12).
 */
export function interpreterWord(word: string): boolean {
  const unquoted = trimDotsAndSpaces(word.replace(QUOTES, ''));
  return INTERPRETER_ANYWHERE.has(
    trimDotsAndSpaces(unquoted.replace(COMMAND_SUFFIX, '')).toLowerCase(),
  );
}

/** The dashes a parameter may start with (W6): `-`, `--`, a Unicode dash or two, or `/`. */
const PARAMETER_LEAD = /^(?:[-\u2013\u2014\u2015]{1,2}|\/)/;

/** The encoded-command parameter's full name, lower case, and its alias, which is no prefix. */
const ENCODED_PARAMETER = 'encodedcommand';
const ENCODED_ALIAS = 'ec';

/**
 * A parameter word's name, lower case, and its `:value` (W6), or undefined for a word that does not
 * start like a parameter.
 */
function parameterOf(word: string): { name: string; value: string | undefined } | undefined {
  const lead = PARAMETER_LEAD.exec(word);
  if (lead === null) return undefined;
  const rest = word.slice(lead[0].length);
  const colon = rest.indexOf(':');
  const name = (colon >= 0 ? rest.slice(0, colon) : rest).toLowerCase();
  if (name === '') return undefined;
  return { name, value: colon >= 0 ? rest.slice(colon + 1) : undefined };
}

/** A run of the Windows readings' whitespace, global, to remove it from a payload. */
const WHITESPACE_ALL = new RegExp(WHITESPACE.source, 'g');

/** A word a base64 decoder accepts (with whitespace removed), before the length test. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * W3 (WIN5C-003, premise P-16): a plausible encoded payload, any word that a base64 decoder
 * accepts. With its quotes and whitespace removed (the .NET decoder skips whitespace), it is not
 * empty, its length is a multiple of 4, and it holds only `A`-`Z`, `a`-`z`, `0`-`9`, `+` and `/`,
 * with at most two `=` at the end. The decoded bytes are not judged: a word in doubt counts.
 */
function base64Payload(word: string): boolean {
  const bare = word.replace(QUOTES, '').replace(WHITESPACE_ALL, '');
  return bare.length > 0 && bare.length % 4 === 0 && BASE64.test(bare);
}

/**
 * W3 on the words of one simple command of any reading, whatever its command word (a renamed copy
 * of the binary counts): a prefix of `-EncodedCommand` of length 2 or more (`-e`, `-en`, `-enc`, …)
 * or the alias `-ec`, with any dash, `--` or `/` before it, followed by a plausible encoded payload
 * (the next word, or its `:value`); or a prefix of `-Command` or of `-File` followed by a lone `-`,
 * a script on stdin (premise P-19). Each word is read once, so the cost is linear (rule 8).
 */
export function encodedOrStdinScript(words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    const parameter = parameterOf(words[i]!);
    if (parameter === undefined) continue;
    const { name, value } = parameter;
    const operand = value === undefined || value === '' ? words[i + 1] : value;
    if (operand === undefined) continue;
    if ((ENCODED_PARAMETER.startsWith(name) || name === ENCODED_ALIAS) && base64Payload(operand)) {
      return true;
    }
    if (('command'.startsWith(name) || 'file'.startsWith(name)) && operand === '-') return true;
  }
  return false;
}

/**
 * Whether a word of `findstr` is a `/f:` switch (W3: `findstr` reads its file list from that file,
 * or from stdin for `/f:/`): any `/` part, or the `-` form that A16 reads for `findstr`, whose
 * letters end in `f` and that has a `:` value.
 */
function findstrFileList(word: string): boolean {
  const switches = word.startsWith('-') ? '/' + word.slice(1) : word;
  return switchesOf(switches).some(({ letters, valued }) => valued && letters.endsWith('f'));
}

/**
 * W3 on one simple command of a Windows reading (tier U):
 * - a command word (every start, cut ones included) one of whose W2 names is a W3 name
 *   (`interpreterName`), or that is `.` itself (dot-sourcing);
 * - any word that is a W3 name that matches anywhere (`interpreterWord`);
 * - `findstr` with a `/f:` value, in its glued rest or any of its arguments;
 * - the call operator `&` at the start of a command followed by no word (a group or a script block
 *   follows) or by a word that is not a literal name (it holds a `$` or starts with `@`);
 * - an encoded payload or a script on stdin (`encodedOrStdinScript`).
 * The words are scanned once, and so is each start, so the cost is linear (rule 8).
 */
export function interpreterCommand({ words, starts }: SimpleCommand): boolean {
  if (words.some(interpreterWord)) return true;
  if (encodedOrStdinScript(words)) return true;
  if (words[0] === '&' && !literalName(words[1])) return true;
  /** Whether a `/f:` word stands at this index or later (computed once, when a findstr needs it). */
  let fileListFrom: boolean[] | undefined;
  for (const { word, glued, from } of starts) {
    if (word.replace(QUOTES, '') === '.') return true;
    const names = commandNamesOf(word);
    if (names.some(interpreterName)) return true;
    if (!names.includes('findstr')) continue;
    if (glued !== undefined && findstrFileList(glued)) return true;
    if (fileListFrom === undefined) {
      fileListFrom = new Array<boolean>(words.length + 1).fill(false);
      for (let i = words.length - 1; i >= 0; i--) {
        fileListFrom[i] = fileListFrom[i + 1]! || findstrFileList(words[i]!);
      }
    }
    if (fileListFrom[Math.min(from, words.length)]) return true;
  }
  return false;
}

/** Whether the word after the call operator `&` is a literal name (not a variable or a splat). */
function literalName(word: string | undefined): boolean {
  return word !== undefined && word !== '' && !word.includes('$') && !word.startsWith('@');
}

/**
 * W3 anywhere in the line (tier U): `[scriptblock]::` (`Create` builds code from a string), the
 * stop-parsing token `--%` (the rest of the line goes to the program unread).
 */
export function interpreterLine(value: string): boolean {
  return value.includes('--%') || /scriptblock\s*\]\s*::/i.test(value);
}

// -------------------------------------------------------------------------------------------------
// W5: string building in expression context (tier A).
// -------------------------------------------------------------------------------------------------

/** The operators W5 counts in expression context, lower case, without their dash. */
const STRING_OPERATORS = new Set([
  'f',
  'join',
  'replace',
  'creplace',
  'ireplace',
  'split',
  'csplit',
  'isplit',
  'as',
]);

/** A PowerShell numeric literal that may start a statement (`1`, `0x1F`, `2.5e3`, `10kb`, `3L`). */
const NUMBER_LITERAL =
  /^(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?:ul|lu|uy|us|kb|mb|gb|tb|pb|l|d|u|y|s|n)?$/i;

/** A character of a bare PowerShell name or number (for a statement's first token). */
const NAME_CHAR = /[0-9A-Za-z_.]/;

/** A character that may follow a `$` in a variable name (W4's forms, read loosely). */
const VARIABLE_CHAR = new RegExp(String.raw`[\p{L}\p{Nd}_?:]`, 'u');

/**
 * W5 (§3.4.1): whether the PowerShell reading finds string building in expression context, outside
 * quotes. Expression context is: inside `( … )`, `$( … )`, `@( … )` or `{ … }`; after an assignment
 * operator standing alone (`=`, `+=`, …); or a statement that starts with a quote (a here-string
 * too), a numeric literal, a variable, `[` or `(`. The forms counted there: `+`; the operators `-f`,
 * `-join`, `-replace`, `-creplace`, `-ireplace`, `-split` (and `-csplit`, `-isplit`) and `-as`
 * (any dash of W6), at the start of a token or glued to their left operand: right after a quote, a
 * `)` or `}`, a variable, a member name or a number (`"{0}"-f'x'`, `(…)-join''`, `1-replace'1','x'`;
 * group (d)'s adversarial check, finding 1); a cast or type `[…]` (a `[` that starts a token:
 * `[char]46`, `[IO.File]::`); an index `[…]` right after a quote, `)`, `}` or a variable; and a
 * method call `.Name(`. In argument mode none of them counts (premise P-11), so
 * `docker compose -f x.yml`, `chmod +x run.sh` and `pip install pkg[dev]` stay kept; member access
 * with no call (`(gc x).Length`) is allowed. Quotes are read as `psScan`'s full scan reads them
 * (curly ones, doubled quotes, here-strings), and so are comments, which count for nothing.
 *
 * Where a comment starts is read two ways, and the line counts if either reading finds string
 * building (finding 2): a `#` at the start of a token (after whitespace, a separator, a bracket or
 * an operator character), and a `#` where `psScan` starts one, at the start of a word, so not after
 * `/`, `=`, `,`, `+` or `*` inside a word (`echo a/#b; gc ('.e'+'nv')` reads the second statement).
 * The second reading agrees with `psUnclosed` on comments, so a quote it finds not closed is tier U
 * already; the first one keeps every line this function counted before. Two passes, each reading
 * each character a bounded number of times (the lookahead of a method call, an operator name or a
 * number stops at its end and moves the scan past it), so the cost is linear in the line (rule 8).
 */
export function psStringBuilding(value: string): boolean {
  return (
    stringBuildingScan(value, false) || (value.includes('#') && stringBuildingScan(value, true))
  );
}

/**
 * One pass of `psStringBuilding`: a `#` starts a comment at the start of a token, or, with
 * `wordComments`, at the start of a word as `psScan` reads it.
 */
function stringBuildingScan(value: string, wordComments: boolean): boolean {
  /** Open `(` and `{` (and `$(`, `@(`): everything inside is expression context. */
  let depth = 0;
  /** The current statement (at depth 0) is in expression context. */
  let statementExpression = false;
  /** The next character that is not whitespace starts a statement. */
  let statementStart = true;
  /** The previous character starts a token (after whitespace, an operator, `(`, `,` …). */
  let tokenStart = true;
  /**
   * The next character starts a word as `psScan` reads it (after whitespace, `;`, `|`, `&`, `<`,
   * `>`, a bracket or a block comment; not after a quote, a variable or an operator character).
   */
  let wordStart = true;
  /**
   * What the previous character ended: a quote, a group or block, a variable, a member name (with
   * no call), a number, or anything else.
   */
  let previous: 'quote' | 'close' | 'variable' | 'member' | 'number' | 'other' = 'other';
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    // Quotes and here-strings: their text counts for nothing; a statement may start with them.
    if (char === '@' && tokenStart && hereStringAt(value, i + 1)) {
      if (statementStart) statementExpression = true;
      statementStart = false;
      const closing = PS_SINGLE.test(value[i + 1]!) ? PS_SINGLE : PS_DOUBLE;
      let at = lineBreakFrom(value, i);
      while (at >= 0 && !(closing.test(value[at + 1] ?? '') && value[at + 2] === '@')) {
        at = lineBreakFrom(value, at + 1);
      }
      if (at < 0) return false; // Not closed: tier U already (`psUnclosed`).
      i = at + 2;
      tokenStart = false;
      wordStart = false;
      previous = 'quote';
      continue;
    }
    if (PS_SINGLE.test(char) || PS_DOUBLE.test(char)) {
      if (statementStart) statementExpression = true;
      statementStart = false;
      const closing = PS_SINGLE.test(char) ? PS_SINGLE : PS_DOUBLE;
      let at = i + 1;
      for (; at < value.length; at++) {
        if (!closing.test(value[at]!)) continue;
        if (closing.test(value[at + 1] ?? '')) at++;
        else break;
      }
      if (at >= value.length) return false; // Not closed: tier U already.
      i = at;
      tokenStart = false;
      wordStart = false;
      previous = 'quote';
      continue;
    }
    // Comments: `#` at the start of a token (or of a word) to the end of the line, and `<# … #>`.
    if (char === '#' && (wordComments ? wordStart : tokenStart)) {
      const end = lineBreakFrom(value, i);
      if (end < 0) break;
      i = end - 1;
      continue;
    }
    if (char === '<' && value[i + 1] === '#') {
      const end = value.indexOf('#>', i + 2);
      if (end < 0) break;
      i = end + 1;
      tokenStart = true;
      wordStart = true;
      previous = 'other';
      continue;
    }
    if (WHITESPACE.test(char)) {
      if ((char === '\n' || char === '\r') && depth === 0) {
        statementStart = true;
        statementExpression = false;
      }
      tokenStart = true;
      wordStart = true;
      previous = 'other';
      continue;
    }
    // A statement ends at `;`, `|`, `&&`, `||` and cmd's `&`, not at the `&` of a redirection
    // (`2>&1`).
    if (depth === 0 && (char === ';' || char === '|' || (char === '&' && value[i - 1] !== '>'))) {
      statementStart = true;
      statementExpression = false;
      tokenStart = true;
      wordStart = true;
      previous = 'other';
      continue;
    }
    if (statementStart) {
      statementStart = false;
      if (char === '$' || char === '[' || char === '(') statementExpression = true;
      else if (/\d/.test(char)) {
        let end = i;
        while (end < value.length && NAME_CHAR.test(value[end]!)) end++;
        if (NUMBER_LITERAL.test(value.slice(i, end))) statementExpression = true;
      }
    }
    if (char === '(' || char === '{') {
      depth++;
      tokenStart = true;
      wordStart = true;
      previous = 'other';
      continue;
    }
    if (char === ')' || char === '}') {
      if (depth > 0) depth--;
      tokenStart = false;
      wordStart = true;
      previous = 'close';
      continue;
    }
    const expression = depth > 0 || statementExpression;
    // An assignment operator standing alone at depth 0 (`$x = …` starts with `$` anyway).
    if (!expression && char === '=' && tokenStart && WHITESPACE.test(value[i + 1] ?? ' ')) {
      statementExpression = true;
    }
    if (char === '$') {
      // A variable: `${…}` to its `}`, or `$name`; it may be followed by an index.
      if (value[i + 1] === '{') {
        const close = value.indexOf('}', i + 2);
        i = close < 0 ? value.length : close;
      } else {
        while (i + 1 < value.length && VARIABLE_CHAR.test(value[i + 1]!)) i++;
      }
      tokenStart = false;
      wordStart = false;
      previous = 'variable';
      continue;
    }
    if (expression) {
      /** Right after a quote, a `)` or `}`, or a variable (an index or a glued operator). */
      const glued = previous === 'quote' || previous === 'close' || previous === 'variable';
      if (char === '+') return true;
      if (char === '[' && (tokenStart || glued)) return true;
      if (
        (char === '-' || PS_DASH.test(char)) &&
        (tokenStart || glued || previous === 'member' || previous === 'number')
      ) {
        let end = i + 1;
        while (end < value.length && /[A-Za-z]/.test(value[end]!)) end++;
        const name = value.slice(i + 1, end).toLowerCase();
        if (STRING_OPERATORS.has(name) && !/[0-9A-Za-z_]/.test(value[end] ?? '')) return true;
        i = end - 1;
        tokenStart = false;
        wordStart = false;
        previous = 'other';
        continue;
      }
      if (char === '.' && !tokenStart) {
        let end = i + 1;
        while (end < value.length && /[0-9A-Za-z_]/.test(value[end]!)) end++;
        const member = end > i + 1 && /[A-Za-z_]/.test(value[i + 1]!);
        if (member && value[end] === '(') return true;
        i = end - 1;
        tokenStart = false;
        wordStart = false;
        previous = member ? 'member' : 'other';
        continue;
      }
      // A number that starts a token (`1`, `0x1F`, `2.5e3`, `10kb`): an operator may be glued to it.
      if (tokenStart && /\d/.test(char)) {
        let end = i;
        while (end < value.length && NAME_CHAR.test(value[end]!)) end++;
        if (NUMBER_LITERAL.test(value.slice(i, end))) {
          i = end - 1;
          tokenStart = false;
          wordStart = false;
          previous = 'number';
          continue;
        }
      }
    }
    // An operator character ends a token: what follows it starts one.
    tokenStart = char === ',' || char === '=' || char === '+' || char === '*' || char === '/';
    previous = 'other';
    // `psScan` ends a word at `;`, `|`, `&`, `<` and `>` at any depth (the digits of a redirection's
    // `>&1` too); an operator character does not end one.
    wordStart = char === ';' || char === '|' || char === '&' || char === '<' || char === '>';
    if (char === '&' && value[i - 1] === '>') {
      while (/\d/.test(value[i + 1] ?? '')) i++;
    }
  }
  return false;
}

// -------------------------------------------------------------------------------------------------
// W8: recursive forms.
// -------------------------------------------------------------------------------------------------

/** Get-ChildItem and its aliases, by their W2 command word. */
const CHILD_ITEM = new Set(['get-childitem', 'gci', 'ls', 'dir']);

/**
 * Whether a PowerShell parameter word of Get-ChildItem makes it recursive: any prefix of `-Recurse`
 * or `-Depth`, or the alias `-s`, also in its `-Name:value` form (`-Recurse:$false` included).
 */
function recursiveParameter(word: string): boolean {
  if (!word.startsWith('-')) return false;
  const name = word.slice(1).split(':')[0]!.toLowerCase();
  if (name === '') return false;
  return 'recurse'.startsWith(name) || 'depth'.startsWith(name) || name === 's';
}

/**
 * The cmd switches of a word (`/s`, `/S`, `/s/m`, `/si`, `/d:src`): for each `/` part, the letters
 * before its first `:` (read letter by letter, so a cluster counts each letter) and whether it has a
 * `:` value. Empty for a word that does not start with `/`.
 */
function switchesOf(word: string): { letters: string; valued: boolean }[] {
  if (!word.startsWith('/')) return [];
  return word
    .split('/')
    .slice(1)
    .filter((part) => part !== '')
    .map((part) => {
      const colon = part.indexOf(':');
      return {
        letters: (colon >= 0 ? part.slice(0, colon) : part).toLowerCase(),
        valued: colon >= 0,
      };
    });
}

/**
 * cmd tools that recurse with a switch letter (W8), with their recursive letters: `xcopy /e` too,
 * and `erase`, which is cmd's other name for `del` (round 6, A16).
 */
const RECURSE_SWITCH: ReadonlyMap<string, string> = new Map([
  ['dir', 's'],
  ['findstr', 's'],
  ['where', 'r'],
  ['xcopy', 'se'],
  ['attrib', 's'],
  ['del', 's'],
  ['erase', 's'],
  ['forfiles', 's'],
]);

/**
 * The cmd tools of `RECURSE_SWITCH` whose `-` switch is read as the `/` one, clusters included
 * (`findstr -s`, `findstr -si`, `findstr -d:src`, `where -r`; round 6, A16). cmd refuses
 * `xcopy -s`, and `attrib -s` clears an attribute.
 */
const DASH_SWITCH = new Set(['findstr', 'where']);

/**
 * The cmd tools of `RECURSE_SWITCH` that take switches glued to the end of an argument
 * (`dir src/s`, `xcopy src out/s`, `del old.txt/s`; round 6, A16). `findstr` and `attrib` do not.
 */
const GLUED_TAIL = new Set(['dir', 'xcopy', 'del', 'erase']);

/**
 * Tree walkers that recurse with one whole `/` switch (round 7, B1; Z17 rows CX.icacls, CX.cacls,
 * CX.takeown, CX.compact, CX.cipher and CX.replace), by their W2 name, with the switch's name.
 */
const WHOLE_SWITCH: ReadonlyMap<string, string> = new Map([
  ['icacls', 't'],
  ['cacls', 't'],
  ['takeown', 'r'],
  ['compact', 's'],
  ['cipher', 's'],
  ['replace', 's'],
]);

/**
 * Whether a word of a `WHOLE_SWITCH` tool is its recursive switch: a word that starts with `/`,
 * each of its `/` pieces read as one whole switch, case folded, with an optional `:value`
 * (`/t`, `/T`, `/s:src`), never letter by letter, so `/setowner`, `/grant` and `/c` are not. Only
 * the `/` form: no `-` switch and no glued tail, since Z17 measured neither (B1).
 */
function wholeSwitch(word: string, name: string): boolean {
  if (!word.startsWith('/')) return false;
  return word
    .split('/')
    .some((piece) => piece !== '' && piece.split(':')[0]!.toLowerCase() === name);
}

/**
 * Whether the glued tail of an argument that does not start with `/` holds a recursive switch: the
 * part after its first `/`, split at each further `/`, each piece read as one whole switch (case
 * folded, with an optional `:value`), never letter by letter, so `dir src/sub` and `dir src/app.ts`
 * stay paths (round 6, A16).
 */
function gluedTailRecursive(word: string, letters: string): boolean {
  const slash = word.indexOf('/');
  if (slash <= 0) return false;
  return word
    .slice(slash + 1)
    .split('/')
    .some((piece) => {
      const name = piece.split(':')[0]!.toLowerCase();
      return name.length === 1 && letters.includes(name);
    });
}

/**
 * W8, by the W2 command word: `true` for a name that is recursive whatever its arguments
 * (`robocopy`); a test of one argument word for a name that is recursive with a parameter or a
 * switch (Get-ChildItem, `gci`, `ls` or `dir` with a recursive parameter; `dir /s`, `findstr /s`
 * and `/d:`, `where /r`, `xcopy /s` and `/e`, `attrib /s`, `del /s`, `erase /s`, `forfiles /s`;
 * switches by any case and in clusters; a `-` switch for `findstr` and `where`; a switch glued to
 * the end of an argument for `dir`, `xcopy`, `del` and `erase`; one whole `/` switch for `icacls /t`,
 * `cacls /t`, `takeown /r`, `compact /s`, `cipher /s` and `replace /s`); `undefined` for any other
 * name.
 * The command is recursive when the test holds for any of its arguments. The test depends on the
 * name only, so a caller may scan a word once for every start of the same name. (`tree` is in the
 * POSIX recursive tools, looked up by the caller with the W2 command word.)
 */
export function windowsRecursive(name: string): true | ((word: string) => boolean) | undefined {
  if (name === 'robocopy') return true;
  const whole = WHOLE_SWITCH.get(name);
  if (whole !== undefined) return (word) => wholeSwitch(word, whole);
  const childItem = CHILD_ITEM.has(name);
  const recursive = RECURSE_SWITCH.get(name);
  if (!childItem && recursive === undefined) return undefined;
  const dash = DASH_SWITCH.has(name);
  const tail = GLUED_TAIL.has(name);
  return (word) => {
    if (childItem && recursiveParameter(word)) return true;
    if (recursive === undefined) return false;
    const switches = dash && word.startsWith('-') ? '/' + word.slice(1) : word;
    if (tail && !switches.startsWith('/') && gluedTailRecursive(switches, recursive)) return true;
    return switchesOf(switches).some(
      ({ letters, valued }) =>
        [...recursive].some((letter) => letters.includes(letter)) ||
        (name === 'findstr' && valued && letters.endsWith('d')),
    );
  };
}

// -------------------------------------------------------------------------------------------------
// W9: pipelines and groups into readers (tier D6).
// -------------------------------------------------------------------------------------------------

/**
 * W9 (a)'s readers, by their W2 command word: strings and file objects from a pipeline or a group
 * bind to their `-Path`, so they read the files an earlier command names.
 */
const PIPE_READERS = new Set([
  'get-content',
  'gc',
  'cat',
  'type',
  'copy-item',
  'cp',
  'copy',
  'cpi',
  'move-item',
  'mv',
  'move',
  'mi',
  'import-csv',
  'ipcsv',
  'import-clixml',
]);

/** W9 (b)'s readers: they search piped strings as text, but read the file of a file object. */
const PIPE_SEARCHERS = new Set(['select-string', 'sls', 'format-hex', 'fhx']);

/** W9 (b)'s known text-only cmdlets (`Select-Object` only without `-ExpandProperty`). */
const TEXT_ONLY = new Set([
  'write-output',
  'echo',
  'write',
  'select-object',
  'select',
  'out-string',
  'sort-object',
  'sort',
  'get-unique',
  'measure-object',
  'convertto-json',
]);

/**
 * The cmdlet names and aliases the reader knows (W9 (b): a command word that is none of them, not an
 * alias of `PS_ALIASES` and not of the form `Verb-Noun` is a native program).
 */
const KNOWN_CMDLETS = new Set([...PIPE_READERS, ...PIPE_SEARCHERS, ...TEXT_ONLY, ...CHILD_ITEM]);

/**
 * Windows PowerShell 5.1's built-in aliases and what each stands for, lower case (group (f), the
 * host's fail-closed fix after group (e)'s review): `Get-Alias` in `powershell.exe -NoProfile` on
 * the VM, 5.1.26100 (scratch `c5/s2/f/vm/aliases.out`). An alias is a cmdlet, a function or a
 * program that PowerShell names, never a native program of W9 (b), so `gi src | sls TODO` counts.
 */
const PS_ALIASES: ReadonlyMap<string, string> = new Map([
  ['%', 'foreach-object'],
  ['?', 'where-object'],
  ['ac', 'add-content'],
  ['asnp', 'add-pssnapin'],
  ['cat', 'get-content'],
  ['cd', 'set-location'],
  ['cfs', 'convertfrom-string'],
  ['chdir', 'set-location'],
  ['clc', 'clear-content'],
  ['clear', 'clear-host'],
  ['clhy', 'clear-history'],
  ['cli', 'clear-item'],
  ['clp', 'clear-itemproperty'],
  ['cls', 'clear-host'],
  ['clv', 'clear-variable'],
  ['cnsn', 'connect-pssession'],
  ['compare', 'compare-object'],
  ['copy', 'copy-item'],
  ['cp', 'copy-item'],
  ['cpi', 'copy-item'],
  ['cpp', 'copy-itemproperty'],
  ['curl', 'invoke-webrequest'],
  ['cvpa', 'convert-path'],
  ['dbp', 'disable-psbreakpoint'],
  ['del', 'remove-item'],
  ['diff', 'compare-object'],
  ['dir', 'get-childitem'],
  ['dnsn', 'disconnect-pssession'],
  ['ebp', 'enable-psbreakpoint'],
  ['echo', 'write-output'],
  ['epal', 'export-alias'],
  ['epcsv', 'export-csv'],
  ['epsn', 'export-pssession'],
  ['erase', 'remove-item'],
  ['etsn', 'enter-pssession'],
  ['exsn', 'exit-pssession'],
  ['fc', 'format-custom'],
  ['fhx', 'format-hex'],
  ['fl', 'format-list'],
  ['foreach', 'foreach-object'],
  ['ft', 'format-table'],
  ['fw', 'format-wide'],
  ['gal', 'get-alias'],
  ['gbp', 'get-psbreakpoint'],
  ['gc', 'get-content'],
  ['gci', 'get-childitem'],
  ['gcm', 'get-command'],
  ['gcs', 'get-pscallstack'],
  ['gdr', 'get-psdrive'],
  ['ghy', 'get-history'],
  ['gi', 'get-item'],
  ['gjb', 'get-job'],
  ['gl', 'get-location'],
  ['gm', 'get-member'],
  ['gmo', 'get-module'],
  ['gp', 'get-itemproperty'],
  ['gps', 'get-process'],
  ['gpv', 'get-itempropertyvalue'],
  ['group', 'group-object'],
  ['gsn', 'get-pssession'],
  ['gsnp', 'get-pssnapin'],
  ['gsv', 'get-service'],
  ['gu', 'get-unique'],
  ['gv', 'get-variable'],
  ['gwmi', 'get-wmiobject'],
  ['h', 'get-history'],
  ['history', 'get-history'],
  ['icm', 'invoke-command'],
  ['iex', 'invoke-expression'],
  ['ihy', 'invoke-history'],
  ['ii', 'invoke-item'],
  ['ipal', 'import-alias'],
  ['ipcsv', 'import-csv'],
  ['ipmo', 'import-module'],
  ['ipsn', 'import-pssession'],
  ['irm', 'invoke-restmethod'],
  ['ise', 'powershell_ise.exe'],
  ['iwmi', 'invoke-wmimethod'],
  ['iwr', 'invoke-webrequest'],
  ['kill', 'stop-process'],
  ['lp', 'out-printer'],
  ['ls', 'get-childitem'],
  ['man', 'help'],
  ['md', 'mkdir'],
  ['measure', 'measure-object'],
  ['mi', 'move-item'],
  ['mount', 'new-psdrive'],
  ['move', 'move-item'],
  ['mp', 'move-itemproperty'],
  ['mv', 'move-item'],
  ['nal', 'new-alias'],
  ['ndr', 'new-psdrive'],
  ['ni', 'new-item'],
  ['nmo', 'new-module'],
  ['npssc', 'new-pssessionconfigurationfile'],
  ['nsn', 'new-pssession'],
  ['nv', 'new-variable'],
  ['ogv', 'out-gridview'],
  ['oh', 'out-host'],
  ['popd', 'pop-location'],
  ['ps', 'get-process'],
  ['pushd', 'push-location'],
  ['pwd', 'get-location'],
  ['r', 'invoke-history'],
  ['rbp', 'remove-psbreakpoint'],
  ['rcjb', 'receive-job'],
  ['rcsn', 'receive-pssession'],
  ['rd', 'remove-item'],
  ['rdr', 'remove-psdrive'],
  ['ren', 'rename-item'],
  ['ri', 'remove-item'],
  ['rjb', 'remove-job'],
  ['rm', 'remove-item'],
  ['rmdir', 'remove-item'],
  ['rmo', 'remove-module'],
  ['rni', 'rename-item'],
  ['rnp', 'rename-itemproperty'],
  ['rp', 'remove-itemproperty'],
  ['rsn', 'remove-pssession'],
  ['rsnp', 'remove-pssnapin'],
  ['rujb', 'resume-job'],
  ['rv', 'remove-variable'],
  ['rvpa', 'resolve-path'],
  ['rwmi', 'remove-wmiobject'],
  ['sajb', 'start-job'],
  ['sal', 'set-alias'],
  ['saps', 'start-process'],
  ['sasv', 'start-service'],
  ['sbp', 'set-psbreakpoint'],
  ['sc', 'set-content'],
  ['select', 'select-object'],
  ['set', 'set-variable'],
  ['shcm', 'show-command'],
  ['si', 'set-item'],
  ['sl', 'set-location'],
  ['sleep', 'start-sleep'],
  ['sls', 'select-string'],
  ['sort', 'sort-object'],
  ['sp', 'set-itemproperty'],
  ['spjb', 'stop-job'],
  ['spps', 'stop-process'],
  ['spsv', 'stop-service'],
  ['start', 'start-process'],
  ['sujb', 'suspend-job'],
  ['sv', 'set-variable'],
  ['swmi', 'set-wmiinstance'],
  ['tee', 'tee-object'],
  ['trcm', 'trace-command'],
  ['type', 'get-content'],
  ['wget', 'invoke-webrequest'],
  ['where', 'where-object'],
  ['wjb', 'wait-job'],
  ['write', 'write-output'],
]);

/**
 * Whether a stage before a W9 (b) reader passes only text: each of its command words is a native
 * program or a known text-only cmdlet, and a `Select-Object` has no prefix of `-ExpandProperty`.
 */
function textStage({ words, starts }: SimpleCommand): boolean {
  for (const { word } of starts) {
    for (const name of commandNamesOf(word)) {
      const cmdlet = PS_ALIASES.get(name) ?? name;
      const native = !KNOWN_CMDLETS.has(name) && !PS_ALIASES.has(name) && !/^[a-z]+-./.test(name);
      if (!native && !TEXT_ONLY.has(cmdlet)) return false;
      if (cmdlet === 'select-object') {
        const expands = words.some((each) => {
          const parameter = parameterOf(each);
          return parameter !== undefined && 'expandproperty'.startsWith(parameter.name);
        });
        if (expands) return false;
      }
    }
  }
  return true;
}

/**
 * W9 on the commands of one PowerShell scan: a W9 (a) or (b) reader with pipeline input or with a
 * group or `@(…)` argument; a W9 (b) reader with pipeline input only unless every earlier command of
 * its statement is a text stage. A group argument binds to the path parameter (premise P-14), so a
 * W9 (b) reader with one counts whatever feeds the group. Every earlier command of the statement
 * counts as a stage, the groups and blocks inside the pipeline included (fail closed).
 *
 * A group argument counts once a later command of its statement does not start with a quote: a
 * group of string expressions alone (`gc ('.e'+'nv')`) is W5's (tier A), and its words are judged
 * as everywhere (W5.21 stays kept with no pattern set). A group led by a digit, `$` or `[` counts
 * (`gc (7z l a.zip)`). Every later command of the statement counts as the group's, so a pipeline
 * after the group counts too (fail closed). One pass, so the cost is linear in the line (rule 8).
 */
function readerFed(commands: readonly SimpleCommand[]): boolean {
  let statement: number | undefined;
  let loud = false;
  let group = false;
  for (const command of commands) {
    if (command.statement !== statement) {
      statement = command.statement;
      loud = false;
      group = false;
    }
    if (group && !command.expression) return true;
    const names = command.starts.flatMap(({ word }) => commandNamesOf(word));
    const reader = names.some((name) => PIPE_READERS.has(name));
    const searcher = names.some((name) => PIPE_SEARCHERS.has(name));
    if ((reader || searcher) && command.grouped) group = true;
    if (command.piped && (reader || (searcher && loud))) return true;
    if (!textStage(command)) loud = true;
  }
  return false;
}

/**
 * W9 (pipelines and groups into readers, tier D6) in the PowerShell reading: each of its scans on
 * its own, since the earlier stages are those of the same scan.
 */
export function pipedReader(value: string): boolean {
  if (readerFed(psScan(value, true).commands)) return true;
  return PS_FULL_ONLY.test(value) && readerFed(psScan(value, false).commands);
}

// -------------------------------------------------------------------------------------------------
// W7: path forms; W10: Windows wildcards; W12: lookups (rule 5).
// -------------------------------------------------------------------------------------------------

/**
 * W12 (rule 5): a path that no lookup may take, as the deps spy of the cases reads one (Z4): a share
 * or another `\\` or `//` path that is not a local device path (`\\?\C:\x`, `\\.\C:\x`, which name
 * the local `C:\x` while they hold no `..` segment: Win32 climbs `..` above `C:` in a `\\.\` path,
 * so `\\.\C:\..\UNC\h\s` opens a share), an NT path (`\??\…`) and a device path (`\device\…`). As a
 * word of a command line it is excluded with no lookup (W7: UNC, loopback admin shares, `\\wsl$`,
 * WebDAV `\\h@SSL\…`, `\\?\GLOBALROOT\…`, `\\?\Volume{…}\…`, `\??\…`).
 */
export function networkShaped(path: string): boolean {
  if (/^[\\/]{2}[?.][\\/][A-Za-z]:[\\/]/.test(path) && !/[\\/]\.\.(?:[\\/]|$)/.test(path)) {
    return false;
  }
  return /^(?:[\\/]{2}|[\\/]\?\?[\\/]|[\\/]device[\\/])/i.test(path);
}

/** The file system provider's prefixes (W7), in any case. */
const FILESYSTEM_PREFIX = /^(?:microsoft\.powershell\.core\\)?filesystem::/i;

/** The POSIX reading's drive forms (W7): `/x/…`, `/mnt/x/…` and `/cygdrive/x/…` name `X:\…`. */
const MSYS_DRIVE = /^\/(?:mnt\/|cygdrive\/)?([A-Za-z])\//;

/**
 * W7: the other words that a word names on Windows, each judged as a word (they only add): without
 * a `FileSystem::` or `Microsoft.PowerShell.Core\FileSystem::` prefix; a local device path
 * (`\\?\X:\…`, `\\.\X:\…`) as `X:\…`; a POSIX drive form as
 * `X:\…`; without the stream part of its last segment (`name:stream`, `name:stream:$type`, premise
 * P-18), where the colon follows a name that is not a lone drive letter, so `ls C:src` keeps its
 * reading; with the trailing dots and spaces of its segments removed, as Windows removes them before
 * it opens a file. Each step also reads the forms of the steps before it. Linear in the word (rule
 * 8): no pattern here retries along a run.
 */
export function pathForms(word: string): string[] {
  const forms = [word];
  const step = (form: (each: string) => string | undefined): void => {
    for (const each of [...forms]) {
      const next = form(each);
      if (next !== undefined && next !== '' && !forms.includes(next)) forms.push(next);
    }
  };
  step((each) => each.replace(FILESYSTEM_PREFIX, ''));
  step((each) => /^[\\/]{2}[?.][\\/]([A-Za-z]:[\\/].*)$/s.exec(each)?.[1]);
  step((each) => {
    const drive = MSYS_DRIVE.exec(each);
    if (drive === null) return undefined;
    return `${drive[1]!.toUpperCase()}:\\${each.slice(drive[0].length).replace(/\//g, '\\')}`;
  });
  step((each) => {
    const segments = each.split(/([\\/])/);
    const last = segments.length - 1;
    const device = /^[\\/]{2}[?.][\\/]/.test(each);
    const cut = segments
      .map((segment, index) => {
        const colon = segment.indexOf(':');
        if (colon <= 0) return segment;
        // A drive (`C:src`, `\\?\C:\…`), and a colon that ends a folder segment (`file:`), stay.
        // A drive is the first segment or the one right after a `\\?\` or `\\.\` prefix (R8).
        const drive =
          colon === 1 && /^[A-Za-z]/.test(segment) && (index === 0 || (index === 6 && device));
        if (drive || (index < last && colon === segment.length - 1)) return segment;
        return segment.slice(0, colon);
      })
      .join('');
    return cut === each ? undefined : cut;
  });
  step(segmentsTrimmed);
  return forms.slice(1);
}

/**
 * The path with the trailing dots and spaces of each segment removed, as Win32 removes them before
 * it opens a file or enters a folder (W7, W11); a segment of only dots and spaces (`.`, `..`) stays.
 */
export function segmentsTrimmed(path: string): string {
  return path
    .split(/([\\/])/)
    .map((segment) => (/[^. ]/.test(segment) ? trimDotsAndSpaces(segment) : segment))
    .join('');
}

/**
 * Windows PowerShell 5.1's own drives that are no file system drive (W7, other providers):
 * `Get-PSDrive` in `powershell.exe -NoProfile` on the VM, 5.1.26100 (scratch
 * `c5/s2/f/vm/psdrives.out`).
 */
const PROVIDER_DRIVES = new Set([
  'alias',
  'cert',
  'env',
  'function',
  'hkcu',
  'hklm',
  'variable',
  'wsman',
]);

/**
 * W7 (§3.4.1): a provider path of the PowerShell reading other than the file system's, tier A: a
 * provider-qualified path (`Registry::HKLM\x`, not `FileSystem::`), `${C:…}` and `${env:X}`, a path
 * on one of PowerShell's own provider drives (`Env:X`, `HKLM:\x`), and a drive name of two or more
 * characters followed by `\` or `/` (`Temp:\x`; not `//`, so a URL stays). Shortcut: another drive
 * name is counted only with a separator after the colon, so `icacls src /grant Users:R`, `echo
 * https://host/#/route` and `docker build -t app:latest .` stay kept, and a drive made by the user
 * (`New-PSDrive`, a W13 command, which makes the folders unknown) named with no separator (`S:x`
 * of a two-letter name) is not; upgrade to every name if a Z17 row or a real call shows one.
 */
export function providerPath(word: string): boolean {
  if (!word.includes(':')) return false;
  if (/^\$\{[^}]*:/.test(word)) return true;
  const qualified = /^(?:[\w.]+\\)?([A-Za-z][\w.]*)::/.exec(word);
  if (qualified !== null) return qualified[1]!.toLowerCase() !== 'filesystem';
  const drive = /^([A-Za-z]\w+):([\\/]?)([\\/]?)/.exec(word);
  if (drive === null) return false;
  if (PROVIDER_DRIVES.has(drive[1]!.toLowerCase())) return true;
  return drive[2] !== '' && drive[3] === '';
}

/**
 * A path segment that is a short name (W7): up to 6 characters, `~N`, an extension of up to 3. W10:
 * a wildcard in `N`, or a trailing `*` (`ENV~?`, `ENV~1*`).
 */
const SHORT_SEGMENT = /^([^~\\/]{1,6})~[\d?*]+(?:\.([^.\\/]{0,3}))?\*?$/;

/** A file or folder name in the form W7's short-name match compares (lower case). */
export interface ShortNameOf {
  /** The name before its last dot, leading dots, other dots and spaces removed (`env` of `.env`). */
  readonly base: string;
  /** The name after its last dot (`local` of `.env.local`), or empty. */
  readonly ext: string;
  /** A folder of an excluded path (`secrets` of `C:\ws\secrets\key`), not its file name. */
  readonly folder: boolean;
}

/**
 * The names of `paths` in the form `shortNameMatch` compares: each path's last segment, and the
 * names of its folders (not a drive).
 */
export function shortNamesOf(paths: Iterable<string>): ShortNameOf[] {
  const out = new Map<string, ShortNameOf>();
  for (const path of paths) {
    const segments = path.split(/[\\/]/);
    segments.forEach((segment, index) => {
      // A drive, and a pattern's `**` or `*` segment (`secrets/**` names the folder `secrets`).
      if (/^[A-Za-z]:$/.test(segment) || /^\*+$/.test(segment)) return;
      const folder = index < segments.length - 1;
      // R4-A1: `İ` (U+0130) lower-cases to two code units (`i` and U+0307); keep its one position.
      // R4-L2 (VM, `c5/s18/vm/n83b.txt`): Windows drops the leading dots and spaces only of a name
      // that starts with a dot (`. .env` is `ENV~2`); after a leading space a dot ends the base, so
      // ` .env` has an empty base and the extension `env` (`4E0F~1.ENV`, hashed).
      const name = segment
        .replace(/^\.[. ]*/, '')
        .replace(/\u0130/g, SHORT_ANY)
        .toLowerCase();
      const dot = name.lastIndexOf('.');
      const base = (dot < 0 ? name : name.slice(0, dot)).replace(/[. ]/g, '');
      const ext = dot < 0 ? '' : name.slice(dot + 1);
      if (base !== '' || ext.replace(/ /g, '') !== '') {
        out.set(`${folder}/${base}.${ext}`, { base, ext, folder });
      }
    });
  }
  return [...out.values()];
}

/** The text before a glob's first wildcard. */
function fixedPart(glob: string): string {
  const at = glob.search(/[*?[{]/);
  return at < 0 ? glob : glob.slice(0, at);
}

const WILDCARD_CHAR = /[*?[{]/;

/** Whether a name that `text` (a name, or a pattern basename's glob) stands for may start with `prefix`. */
function globStarts(text: string, prefix: string): boolean {
  const fixed = fixedPart(text);
  return fixed.length < text.length
    ? prefix.startsWith(fixed) || fixed.startsWith(prefix)
    : text.startsWith(prefix);
}

/** An 8.3 alias that a known name may have (R3): `BASE6~N.EXT3`, lower case. */
export interface ShortAlias {
  readonly alias: string;
  readonly folder: boolean;
  /**
   * A name with a character outside the 8.3 set (fail closed): `alias` is its 8.3 part before that
   * character, and any wildcard segment whose fixed part shares a prefix with it matches (every
   * wildcard segment when it is empty).
   */
  readonly prefix?: boolean;
  /**
   * The hashed alias of a file name's base longer than two characters (a fifth name of a prefix)
   * when Windows numbers the name instead: compared only with a segment that has a `~`, so `ls sec*`
   * stays kept beside `settings.json`. Not marked (any wildcard segment reaches it) in a group
   * (`shortGroupOf`) of five or more known names (F1: `type SE6*` beside `secretfile1.key` to
   * `secretfile9.key`), in a group the caller gives as `crowded` (host-pending item 6: five or more
   * names of the group in an excluded name's folder listing, or a listing that fails), and for a
   * folder name, which is never compared with a last segment. Shortcut: a group whose other names
   * were deleted after the name was made keeps the hashed form but lists fewer than five (fail
   * open); upgrade if Windows' own short name can be read without a lookup per name.
   */
  readonly tilde?: boolean;
}

/** The characters an 8.3 name may hold (lower case), after `+,;=[]` are mapped to `_`. */
const SHORT_BAD = /[^a-z0-9!#$%&'()\-@^_`{}~]/g;

/**
 * In an alias, a character outside the 8.3 set: Windows may keep it (an OEM character such as `É`),
 * map it to `_`, or best-fit it to an ASCII letter (`E`), so it matches any one character of a glob
 * (fail closed). NUL, which no file name holds.
 */
const SHORT_ANY = '\0';

/** In an alias, one digit of Windows' 4-digit hash (VM, `dir /x`: always hex, `CL287B~1.KEY`). */
const SHORT_HEX = '\u0001';

/**
 * In an alias of the R4-L4 model, before a character that may be missing: the character after it
 * matches as usual, or the two are skipped. A control character, which no file name holds.
 */
const SHORT_OPT = '\u0002';

/**
 * R4-L4: a cleaned name part as a DBCS code page may keep it, up to its `ascii`th 8.3 character:
 * the 8.3 characters before the first other one as they are, each later character optional, and
 * each other character an optional `SHORT_ANY` (kept as one or two bytes, mapped to `_`, or dropped).
 * The part holds `ascii` characters at most, so a run of other characters is cut to `ascii` (the
 * same matches; rule 8: a long non-ASCII name gives a short alias).
 */
function dbcsPart(part: string, ascii: number): string {
  let out = '';
  let count = 0;
  let run = 0;
  let free = false;
  for (const char of part) {
    if (count === ascii) break;
    if (char.search(SHORT_BAD) < 0) {
      out += free ? SHORT_OPT + char : char;
      count++;
      run = 0;
    } else {
      free = true;
      // An astral character is two code units, each one `SHORT_ANY` (more, so fail closed).
      for (let unit = 0; unit < char.length && run < ascii; unit++, run++) {
        out += SHORT_OPT + SHORT_ANY;
      }
    }
  }
  return out;
}

/** Windows' 8.3 mapping of a name part: spaces dropped, `+,;=[]` mapped to `_`. */
const cleanShort = (part: string): string => part.replace(/ /g, '').replace(/[+,;=[\]]/g, '_');

/** The dropped 8.3 base (six) and extension (three) that Windows numbers `~1` to `~4` before it hashes. */
export const shortGroupOf = ({ base, ext }: ShortNameOf): string =>
  `${cleanShort(base).replace(SHORT_BAD, '').slice(0, 6)}.${cleanShort(ext).replace(SHORT_BAD, '').slice(0, 3)}`;

/**
 * W10 (R3): the aliases `BASE6~1.EXT3` to `BASE6~4.EXT3` of `names` (real excluded names) and of
 * `patternNames` (W7's cleaned forms: lower case, spaces and all dots but the last dropped), by
 * Windows' 8.3 rules: spaces dropped, `+,;=[]` mapped to `_`. A pattern basename with a wildcard
 * (`.env*`) gives none; a real name's `[` is a character. A character outside the 8.3 set
 * (non-ASCII among them) stays in the alias as `SHORT_ANY`, and such a name also gives a `prefix`
 * alias (fail closed). Each name also gets the hashed form (its first two 8.3 characters and four
 * `SHORT_HEX`), which Windows gives a short base from `~1` and the fifth and later names of a
 * prefix (VM: `secretfile5.key` is `SE67D1~1.KEY`).
 */
export function shortAliases(
  names: readonly ShortNameOf[],
  patternNames: readonly ShortNameOf[] = [],
  crowded: ReadonlySet<string> = new Set(),
): ShortAlias[] {
  const out: ShortAlias[] = [];
  const groups = new Map<string, number>();
  const added: ShortNameOf[] = [];
  const add = (name: ShortNameOf): void => {
    const group = shortGroupOf(name);
    added.push(name);
    groups.set(group, (groups.get(group) ?? 0) + 1);
  };
  const aliasesOf = (name: ShortNameOf): void => {
    const { base, ext, folder } = name;
    const b = cleanShort(base);
    const e = cleanShort(ext);
    // `search` ignores the `g` flag and `lastIndex`.
    const bad = b.search(SHORT_BAD);
    if (bad >= 0 || e.search(SHORT_BAD) >= 0) {
      out.push({ alias: (bad < 0 ? b : b.slice(0, bad)).slice(0, 6), folder, prefix: true });
    }
    // R4-A2 (real NTFS, `dir /x`): Windows drops such a character (`résumé1.doc` is `RSUM1~1.DOC`)
    // and hashes a base of two characters or fewer from `~1` (`clé.key` is `CL287B~1.KEY`, `a b.key`
    // is `ABB16F~1.KEY`), as it does a fifth name of a prefix: the dropped form, and the hashed one.
    const db = b.replace(SHORT_BAD, '');
    const de = e.replace(SHORT_BAD, '').slice(0, 3);
    const dtail = de === '' ? '' : `.${de}`;
    for (let n = 1; n <= 4; n++) {
      out.push({ alias: `${db.slice(0, 6)}~${n}${dtail}`, folder });
      const hashed = `${db.slice(0, 2)}${SHORT_HEX.repeat(4)}~${n}${dtail}`;
      out.push(
        db.length <= 2 ||
          folder ||
          (groups.get(shortGroupOf(name)) ?? 0) >= 5 ||
          crowded.has(shortGroupOf(name))
          ? { alias: hashed, folder }
          : { alias: hashed, folder, tilde: true },
      );
    }
    const tail = e === '' ? '' : `.${e.replace(SHORT_BAD, SHORT_ANY).slice(0, 3)}`;
    const six = b.replace(SHORT_BAD, SHORT_ANY).slice(0, 6);
    for (let n = 1; n <= 4; n++) out.push({ alias: `${six}~${n}${tail}`, folder });
    // R4-L4 (a model, not measured): with `NtfsAllowExtendedCharacterIn8dot3Rename` on and a DBCS
    // OEM code page, Windows keeps such a character, two bytes of the six (`ab秘密cd.key` would be
    // `AB秘密~1.KEY`). The numbered and the hashed form with `dbcsPart`'s optional characters.
    // shortcut: assumes the `BASE~N.EXT` shape and four hex digits; both settings are machine-wide,
    // so the VM does not measure them; upgrade if a DBCS system's `dir /x` shows another shape.
    if ([...(b + e)].some((char) => char === SHORT_ANY || char.charCodeAt(0) > 0x7f)) {
      const dbase = dbcsPart(b, 6);
      const dext = dbcsPart(e, 3);
      const two = dbcsPart(b, 2);
      // An extension whose every character may be dropped may lose its dot too (`x.秘密` is `XD56D~1`).
      const dbcsTail =
        dext === '' ? '' : dext.startsWith(SHORT_OPT) ? `${SHORT_OPT}.${dext}` : `.${dext}`;
      for (let n = 1; n <= 4; n++) {
        out.push({ alias: `${dbase}~${n}${dbcsTail}`, folder });
        const hashed = `${two}${SHORT_HEX.repeat(4)}~${n}${dbcsTail}`;
        out.push(
          db.length <= 2 ||
            folder ||
            (groups.get(shortGroupOf(name)) ?? 0) >= 5 ||
            crowded.has(shortGroupOf(name))
            ? { alias: hashed, folder }
            : { alias: hashed, folder, tilde: true },
        );
      }
    }
  };
  names.forEach(add);
  for (const name of patternNames) {
    // R4-L1: a name of wildcards only (`?*`, which the oracle gives a pattern past its brace-form
    // cap) matches every name, so it gives the empty prefix alias (fail closed).
    if (name.ext === '' && /^[*?]+$/.test(name.base)) {
      out.push({ alias: '', folder: name.folder, prefix: true });
      continue;
    }
    if (/[*?[]/.test(name.base) || /[*?[]/.test(name.ext)) continue;
    // R3-P5: a `{` that `globToRegExp` reads as a literal (no `}` after it) is a character; any
    // other `{` is unclear here, so it gives the empty prefix alias (fail closed).
    const text = name.ext === '' ? name.base : `${name.base}.${name.ext}`;
    const open = text.indexOf('{');
    if (open >= 0 && text.indexOf('}', open) >= 0) {
      out.push({ alias: '', folder: name.folder, prefix: true });
    } else {
      add(name);
    }
  }
  added.forEach(aliasesOf);
  // Names that share their 8.3 part share its aliases: one each (R3-C2, rule 8). A `tilde` copy
  // never hides an unmarked one (F1: `server.key` beside `secretfile1.key` to `secretfile9.key`).
  const seen = new Set<string>();
  return out.filter(({ alias, folder, prefix, tilde }) => {
    const key = `${prefix === true}/${tilde === true}/${folder}/${alias}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Whether `glob` (`*` any run, `?` one character or none) matches all of `text`, where a
 * `SHORT_ANY` of `text` matches any one character but a dot, a `SHORT_HEX` one hex digit, and a
 * `SHORT_OPT` makes the character after it optional (R4-L4). A set of text positions, not a regular
 * expression, so a run of `*` cannot backtrack (rule 8): the cost is the glob's length times the
 * alias's, squared at most.
 */
function globMatches(glob: string, text: string): boolean {
  // The positions reached by skipping optional characters too (a `Set` visits what it gains).
  const close = (set: Set<number>): Set<number> => {
    for (const i of set) if (text[i] === SHORT_OPT) set.add(i + 2);
    return set;
  };
  let at = close(new Set([0]));
  for (const char of glob) {
    const next = new Set<number>();
    for (const i of at) {
      const k = text[i] === SHORT_OPT ? i + 1 : i;
      if (char === '*') for (let j = i; j <= text.length; j++) next.add(j);
      else if (char === '?') next.add(i).add(Math.min(k + 1, text.length));
      // `SHORT_ANY` is never a dot (R4-A2: `*.TS*` stays off `CL????~1.KEY`).
      else if (
        k < text.length &&
        (text[k] === char ||
          (text[k] === SHORT_ANY && char !== '.') ||
          (text[k] === SHORT_HEX && /[0-9a-f]/.test(char)))
      ) {
        next.add(k + 1);
      }
    }
    if (next.size === 0) return false;
    at = close(next);
  }
  return at.has(text.length);
}

/**
 * W10 (R3): whether a segment of `word` with `*` or `?` matches one of `aliases` (`?` may match
 * nothing, fail closed), in any folder; a word's last segment is not compared with folder names.
 * W7 (5c step 2 short-name unification): a literal short-name segment (`CL287B~1.KEY`) is the case
 * with no wildcard, compared with the aliases that are not `prefix` ones (`shortNameMatch` is the
 * prefix rule beside it).
 * Each segment is compared without its trailing dots and spaces (Win32 drops them, and DOS reads
 * `E*.` as "no extension"), the first without a drive (`C:E*` names `E*` in C:'s current folder).
 * Rule 8 (R3-C2): each compare is paid to `charge` (the request's match budget, W16) before it
 * runs; one it cannot pay counts as a match (fail closed).
 */
export function shortAliasMatch(
  word: string,
  aliases: readonly ShortAlias[],
  charge: (units: number) => boolean = () => true,
): boolean {
  if (aliases.length === 0 || !/[*?~]/.test(word)) return false;
  const segments = word.split(/[\\/]/);
  for (const [index, raw] of segments.entries()) {
    const segment = trimDotsAndSpaces(index === 0 ? raw.replace(/^[A-Za-z]:/, '') : raw);
    const wild = /[*?]/.test(segment);
    // A segment of wildcards only matches every long name too: the glob itself judges it.
    if (wild ? !/[^*?]/.test(segment) : !SHORT_SEGMENT.test(segment)) continue;
    const glob = segment.toLowerCase();
    const last = index === segments.length - 1;
    const fixed = glob.slice(0, glob.search(/[*?]/));
    const skipped = ({ tilde }: ShortAlias): boolean => tilde === true && !glob.includes('~');
    const matches = (each: ShortAlias): boolean => {
      const { alias, folder, prefix } = each;
      return (
        !(folder && last) &&
        !skipped(each) &&
        (prefix === true
          ? wild &&
            (alias === '' || (fixed !== '' && (fixed.startsWith(alias) || alias.startsWith(fixed))))
          : globMatches(glob, alias))
      );
    };
    // Per alias, `globMatches`' bound: each `*` walks the alias from each live position (the
    // alias's length + 1, squared), any other glob character steps once from each. A skipped
    // alias costs nothing.
    const stars = glob.split('*').length - 1;
    const others = glob.length - stars + 1;
    const units = aliases.reduce(
      (sum, each) =>
        skipped(each)
          ? sum
          : sum + (each.alias.length + 1) * (others + stars * (each.alias.length + 1)),
      0,
    );
    if (!charge(units) || aliases.some(matches)) {
      return true;
    }
  }
  return false;
}

/**
 * W7 and W10: whether a segment of the word is a short name (`ENV~1`, `ENV~1.LOC`, `SECRET~1`) that
 * may stand for one of `names`: its part before `~` is a prefix of the name's base, and its
 * extension a prefix of the name's (both empty, or both not). A wildcard in either part matches
 * anything from there on (W10: a segment with `~` matches by this rule). `names` are the known
 * excluded names (the last segments of the excluded list's paths and, for a segment before the
 * word's last one, the names of their folders: `..\x\SECRET~1\key`); tier A. A word's last segment
 * is not compared with folder names, so `git diff main~1` stays kept beside an excluded file under
 * `src\main\`. Every folder of an excluded path counts, its ancestors too (`ws`, and on a real disk
 * `Users` and the user's name), so a segment such as `WS~1\` before the last one is tier A (fail
 * closed). `names` also hold the pattern basenames (`ToolInputDeps.patternNames`, R2); a name with
 * a wildcard matches by its fixed part (`globStarts`), and a wildcard in its base may also hold an
 * extension (`.env*` matches `ENV~1.LOC`). Shortcut: a match counts in every folder, also one the
 * reader could resolve, where the plan asks for a tail match (fail closed); upgrade if a case shows
 * a kept line in a folder.
 */
export function shortNameMatch(word: string, names: readonly ShortNameOf[]): boolean {
  if (names.length === 0 || !word.includes('~')) return false;
  const segments = word.split(/[\\/]/);
  for (const [index, segment] of segments.entries()) {
    const short = SHORT_SEGMENT.exec(segment);
    if (short === null) continue;
    const last = index === segments.length - 1;
    const prefix = fixedPart(short[1]!.toLowerCase());
    const ext = short[2] === undefined || short[2] === '' ? undefined : short[2].toLowerCase();
    for (const name of names) {
      if ((name.folder && last) || !globStarts(name.base, prefix)) continue;
      if (ext === undefined) {
        if (name.ext === '') return true;
      } else if (
        name.ext === '' ? WILDCARD_CHAR.test(name.base) : globStarts(name.ext, fixedPart(ext))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * W10: the extra globs of a word that has a wildcard (only adds; the word itself stays): a `?` at a
 * segment's end or before `.` may match nothing (read as `*`, which matches more: fail closed); a
 * trailing `.*` of a segment also matches a name with no extension, so `*.*` matches every name; an
 * extension of 1 to 3 characters also matches the longer extensions that start with it, as a short
 * name's does (`*.loc` matches `.env.local` through `ENV~1.LOC`). The caller bounds the word's
 * length (`MAX_WILDCARD_WORD`), so these patterns stay cheap (rule 8).
 */
export function windowsGlobs(word: string): string[] {
  if (!/[*?]/.test(word)) return [];
  const globs = new Set([
    word.replace(/\?+(?=[.\\/]|$)/g, '*'),
    word.replace(/(?<=[^\\/])\.\*(?=[\\/]|$)/g, ''),
    word.replace(/\.[^.\\/*?]{1,3}(?=[\\/]|$)/g, '$&*'),
  ]);
  globs.delete(word);
  globs.delete('');
  return [...globs];
}

// -------------------------------------------------------------------------------------------------
// W11 and W13: folder changes and session state, for `commandFolders` (§3.2 rule 5).
// -------------------------------------------------------------------------------------------------

/** W11's commands that change the folder (W2 names); `popd` and `Pop-Location` change nothing. */
const FOLDER_CHANGE = new Set(['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location']);

/** W13's commands that set session state a later command line may depend on (W2 names). */
const SESSION_STATE = new Set([
  'set-alias',
  'sal',
  'new-alias',
  'nal',
  'function',
  'filter',
  'register-engineevent',
  'register-objectevent',
  'new-psdrive',
  'ndr',
  'subst',
  'doskey',
  'mklink',
  'import-module',
  'ipmo',
]);

/** The `New-Item -ItemType` values that make a link (W13), a prefix of one included. */
const LINK_TYPES = ['symboliclink', 'junction', 'hardlink'];

/** A PowerShell parameter word, a Unicode dash included (P-2): its name and its `:value`, if any. */
const PS_PARAMETER = /^[-\u2013\u2014\u2015]([A-Za-z]+)(?::(.*))?$/s;

/**
 * W13 and W4 (c): a `[…]::` member access or a statement that starts with `$ExecutionContext` (a
 * .NET or engine call can link a file, change the folder or set a variable). Shortcut: `]::` and
 * `$ExecutionContext` anywhere in the line, quotes included, not only in expression context or at a
 * statement's start (fail closed, and linear: rule 8); upgrade if a kept line shows them in a
 * string.
 */
const ENGINE_CALL = /\]\s*::|\$ExecutionContext\b/i;

/**
 * W11 (found by the argv model's corpus, 2026-11-24): the text of each `$(…)` of a line, which
 * PowerShell runs in the current scope, also inside a double-quoted string or here-string (`"$(cd
 * sub)"`), where the readings see no command. Up to the `)` that closes it, counting `(` and `)`.
 * Undefined (fail closed) when one is not closed, or its text holds another `$(`, a quote, a
 * backtick or a `#`: a `)` inside a string, after an escape or in a comment would end the count
 * early (`"$(')'; cd sub)"`, security review of `01b82f9`), and that `)`'s opener always lies in
 * the text before it. Each text is read once and the next search starts after it, so the cost is
 * linear (rule 8).
 */
function subexpressionTexts(value: string): string[] | undefined {
  const texts: string[] = [];
  for (let at = value.indexOf('$('); at >= 0; at = value.indexOf('$(', at)) {
    let depth = 0;
    let end = at + 1;
    for (; end < value.length; end++) {
      if (value[end] === '(') depth++;
      else if (value[end] === ')' && --depth === 0) break;
    }
    if (end >= value.length) return undefined;
    const text = value.slice(at + 2, end);
    if (text.includes('$(') || /["'`#\u2018-\u201e]/.test(text)) return undefined;
    texts.push(text);
    at = end;
  }
  return texts;
}

/** The W2 names whose arguments W11 and W13 read (`windowsFolderTargets`). */
const READS_ARGUMENTS = new Set([
  ...FOLDER_CHANGE,
  'net',
  'fsutil',
  'new-item',
  'ni',
  'start-process',
]);

/**
 * W13 by a command start's arguments (the glued rest first): `net use`, `fsutil hardlink`, and a
 * link made by `New-Item -ItemType` (any prefix of the parameter's name or of its alias `-Type`,
 * and of the value; a value that is not a literal counts too). W11: `Start-Process
 * -WorkingDirectory` (any prefix from `-Wo`).
 */
function changesByArguments(names: readonly string[], args: readonly string[]): boolean {
  const lower = args.map((arg) => arg.toLowerCase());
  if (names.includes('net') && lower.includes('use')) return true;
  if (names.includes('fsutil') && lower.includes('hardlink')) return true;
  if (
    names.includes('start-process') &&
    lower.some((arg) => /^[-\u2013\u2014\u2015]wo/.test(arg))
  ) {
    return true;
  }
  if (!names.includes('new-item') && !names.includes('ni')) return false;
  for (let i = 0; i < lower.length; i++) {
    const parameter = PS_PARAMETER.exec(lower[i]!);
    if (parameter === null || !/^(?:it|ty)/.test(parameter[1]!)) continue;
    const value = parameter[2] ?? lower[i + 1] ?? '';
    if (
      /[$(@]/.test(value) ||
      (value !== '' && LINK_TYPES.some((type) => type.startsWith(value)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * W11: the targets of one folder change's arguments, or undefined when the folders become unknown.
 * `/d` and parameters are skipped, so the word after `-Path` or `-LiteralPath` is an operand; the
 * value of `-Name:value` is one; `-StackName` (any prefix) is unknown. In the cmd reading (`cmd`)
 * the target is the operands' join with spaces (cmd's `cd` takes the rest of the line, and it does
 * not split at `;`), so in a join of several only cmd's own expansions (`%`, `!`) are unknown, not
 * the PowerShell characters of a later command (`cd src; npm i @types/node`). In the PowerShell
 * reading each operand is a target (a common parameter's value, `-ea 0`, is one). Unknown: no
 * operand, `-` or `+`, a target with `%`, `!`, `$`, a backtick, `~`, a wildcard, `(` or `@`, a
 * provider prefix, a network or device path (`\\…`, `//…`), a bare or drive-relative drive (`X:`,
 * `X:x`), and a target on a drive not in `drives` (D-d: no lookup is made for it). A root-relative
 * target is read on every drive of `drives` (§3.2 rule 6). With `literal` (a folder flag's value in
 * an argv of the cmd reading: the program's own text), only cmd's `%` and `!` and a wildcard are
 * unknown; `$`, a backtick, `~`, `(` and `@` are plain characters there.
 */
function folderTargets(
  args: readonly string[],
  drives: ReadonlySet<string>,
  cmd: boolean,
  literal = false,
): string[] | undefined {
  const operands: string[] = [];
  for (const arg of args) {
    const parameter = PS_PARAMETER.exec(arg);
    if (parameter !== null) {
      if ('stackname'.startsWith(parameter[1]!.toLowerCase())) return undefined;
      if (parameter[2] !== undefined) operands.push(parameter[2]);
      continue;
    }
    if (!/^\/d$/i.test(arg)) operands.push(arg);
  }
  if (operands.length === 0) return undefined;
  const joined = cmd && operands.length > 1;
  const targets: string[] = [];
  // cmd's `cd` removes every quote of its target, `^"` ones too (`cd ^"sub^"` enters `sub`, B1 of
  // the step 3 follow-ups review): the target without quotes is checked and read as well. It also
  // takes `/d` glued to the target (`cd /dsub`, `cd /d"sub"`: Z17 P-4.u and P-4.v), read beside it.
  const line = operands.join(' ');
  const lines = [line, line.replace(/^\/d/i, '')];
  const cmdTargets = new Set(lines.flatMap((one) => [one, one.replace(/"/g, '')]));
  for (const target of cmd ? cmdTargets : operands) {
    if (
      target === '-' ||
      target === '+' ||
      (literal ? /[%!*?]/ : joined ? /[%!]/ : /[%!$`~*?[{(@]/).test(target) ||
      target.includes('::') ||
      providerPath(target) ||
      /^[\\/]{2}/.test(target) ||
      /^[A-Za-z]:(?![\\/])/.test(target)
    ) {
      return undefined;
    }
    const drive = /^([A-Za-z]):/.exec(target);
    if (drive !== null && !drives.has(drive[1]!.toUpperCase())) return undefined;
    if (drive !== null || !/^[\\/]/.test(target) || drives.size === 0) targets.push(target);
    else for (const letter of drives) targets.push(`${letter}:${target}`);
  }
  return targets;
}

/**
 * The long folder flags of `folderFlagValue`, each with the shortest start that counts: `--di`
 * (GNU tar and bsdtar take a start of `--directory`), bsdtar's `--cd`, GNU env's `--chdir` from
 * `--c` (coreutils 9.4 on Lima reads through `env --c sub`, c5/s15/r2), npm's `--prefix` from
 * `--pref` (npm 10 takes `--prefi`; `--pre` is pip's pre-release flag), `--cwd` whole and
 * util-linux's `--wd` from `--w` (`unshare --w sub` and `nsenter --wd=sub` read through, c5/s17).
 */
const LONG_FOLDER_FLAGS: readonly (readonly [string, number])[] = [
  ['directory', 2],
  ['cd', 2],
  ['chdir', 1],
  ['prefix', 4],
  ['cwd', 3],
  ['wd', 1],
];
/**
 * A short-option word that ends its options with `C` (`-C`, `-hC`, `-LCsub`): the letters before it
 * are the ones bsdtar takes without a value (measured on the VM, c5/s11: `tar -h -XC sub` reads
 * through the link for exactly these X), so the rest of the word or the next argument is the
 * folder. GNU tar's no-value letters (`tar --usage`, GNU tar 1.35 on Lima, c5/s15) are added: A, G,
 * M, R, W, d, i and s (bsdtar's `s` takes a value; a wrong folder only adds). The set is matched
 * for every program: GNU make's `-d`, `-e` and `-b` take no value either (GNU make reads through
 * `make -dC sub`, `-eC` and `-bC`, c5/s15/r2 and c5/s17), so `ls -dC` with a wildcard is an
 * accepted cost. `-DCMAKE…`, `-TotalCount:$n` and `-fC` are none: `D` is no option, `T` and `f`
 * take a value.
 */
const C_BUNDLE = /^-[ABGHJLMOPRSUWZabcdehijklmnopqrstuvwxyz]*C(.*)$/s;
/**
 * bsdtar's `-W name=value` and `-W name value`, also bundled (`-hWdirectory=sub`): a long option
 * by its name or a start of it (bsdtar 3.5.3 reads through `-W dir=sub`, c5/s17). GNU tar's `-W` is
 * `--verify`; a wrong folder only adds.
 */
const W_BUNDLE = /^-[ABGHJLMOPRSUWZabcdehijklmnopqrstuvwxyz]*W(.*)$/s;
/** The names whose dashless first word is tar's old option word (`tar hcfC - sub`). */
const TAR_NAMES = new Set(['tar', 'bsdtar', 'gtar', 'gnutar']);

/** `name` or `name=value` when `name` is a start of a long folder flag (`LONG_FOLDER_FLAGS`). */
function longFolderFlag(text: string): RegExpExecArray | null {
  const long = /^([a-z]+)(?:=(.*))?$/s.exec(text);
  const name = long?.[1];
  return name !== undefined &&
    LONG_FOLDER_FLAGS.some(([flag, min]) => name.length >= min && flag.startsWith(name))
    ? long
    : null;
}

/**
 * The argv model's folder flags, shared by the Windows readings (`argvTargets`) and the POSIX
 * reading (`commandFolders`, the owner's Z5 exception of 2026-11-30): the value that `argv[i]` gives
 * as a folder flag, undefined when it is none, null when the folders are unknown. Matched only on
 * whole argv elements: `-C` and a tar bundle that ends its options with `C` (`C_BUNDLE`: the rest of
 * the element, or the next one), a start of a long flag (`LONG_FOLDER_FLAGS`: `--direc`, `--cd`,
 * `--ch`), alone (the next element) or with `=value`, also through bsdtar's `-W` (`W_BUNDLE`).
 * tar's old dashless word with a `C` after a tar name (`tar hcfC - sub`) is unknown when a word
 * follows it (its `C` needs one): its values are later words in the order of its letters. Any tar
 * name counts, not only the command word, so that a wrapper (`env`, `nice -n 5`, `timeout 5`)
 * cannot hide it; `grep tar Config src` is the cost.
 */
export function folderFlagValue(argv: readonly string[], i: number): string | undefined | null {
  const arg = argv[i]!;
  const long = arg.startsWith('--') ? longFolderFlag(arg.slice(2)) : null;
  if (long !== null) return long[2] ?? argv[i + 1];
  const short = C_BUNDLE.exec(arg);
  if (short !== null) return short[1] !== '' ? short[1] : argv[i + 1];
  const w = W_BUNDLE.exec(arg);
  if (w !== null) {
    // The option is the rest of the element, or the next one; its value follows it.
    const at = w[1] !== '' ? i : i + 1;
    const option = longFolderFlag(at === i ? w[1]! : (argv[at] ?? ''));
    if (option !== null) return option[2] ?? argv[at + 1];
  }
  // Letters only with a `C`; not `/^[A-Za-z]*C[A-Za-z]*$/`, which is quadratic on a long run of
  // `C`s that ends in another character (rule 8), now that every POSIX word passes here.
  if (
    /^[A-Za-z]+$/.test(arg) &&
    arg.includes('C') &&
    i > 0 &&
    i + 1 < argv.length &&
    commandNamesOf(argv[i - 1]!).some((name) => TAR_NAMES.has(name))
  ) {
    return null;
  }
  return undefined;
}

/**
 * The argv model (2026-11-24): how the MSVC runtime splits a program's command line into argv,
 * which is what bsdtar, git and every other native program of the corpus receive. The first
 * argument ends at a space or tab outside quotes, its quotes removed. Then at each space or tab
 * outside quotes: `2n` backslashes before a `"` give `n` and the quote opens or closes; `2n+1` give
 * `n` and a literal `"`; other backslashes are literal. `""` inside quotes is a literal `"`; with
 * `quoteStays` the quote stays open (the UCRT's rule), without it the quote closes
 * (`CommandLineToArgvW`'s); `crtArgvs` reads both. One pass (rule 8).
 */
export function crtArgv(line: string, quoteStays: boolean): string[] {
  const argv: string[] = [];
  const blank = (char: string | undefined): boolean => char === ' ' || char === '\t';
  let i = 0;
  while (blank(line[i])) i++;
  let arg = '';
  let quoted = false;
  for (; i < line.length && (quoted || !blank(line[i])); i++) {
    if (line[i] === '"') quoted = !quoted;
    else arg += line[i];
  }
  argv.push(arg);
  for (;;) {
    while (blank(line[i])) i++;
    if (i >= line.length) return argv;
    arg = '';
    quoted = false;
    while (i < line.length && (quoted || !blank(line[i]))) {
      if (line[i] === '\\') {
        let end = i;
        while (line[end] === '\\') end++;
        const count = end - i;
        if (line[end] !== '"') {
          arg += line.slice(i, end);
          i = end;
          continue;
        }
        arg += '\\'.repeat(count >> 1);
        i = end;
        if (count % 2 === 1) {
          arg += '"';
          i++;
          continue;
        }
      }
      if (line[i] === '"') {
        if (quoted && line[i + 1] === '"') {
          arg += '"';
          i += 2;
          if (!quoteStays) quoted = false;
        } else {
          quoted = !quoted;
          i++;
        }
        continue;
      }
      arg += line[i];
      i++;
    }
    argv.push(arg);
  }
}

/** Both of `crtArgv`'s readings of a command line (they differ only at `""` inside quotes). */
function crtArgvs(line: string): string[][] {
  return [crtArgv(line, true), crtArgv(line, false)];
}

/**
 * The cmd reading's argv (the argv model): each command's `line` (`cmdScan`), split as the program
 * splits it (`crtArgvs`). Both readings of a lone CR (`cmdJoined`), and `(` and `)` both as cmd's
 * command ends and as plain characters (cmd hands them to a program outside a block: VM c5/s11), so
 * it only adds argvs.
 */
export function cmdArgvs(value: string): string[][] {
  const joined = cmdJoined(value);
  const lines = new Set<string>();
  for (const text of joined === undefined ? [value] : [value, joined]) {
    for (const parens of [false, true]) {
      for (const { line } of cmdScan(text, false, false, parens).commands) lines.add(line ?? '');
    }
  }
  return [...lines].flatMap(crtArgvs);
}

/** PowerShell's keywords that lead a statement (`if (…)`, `foreach (…)`): no program. */
const PS_KEYWORDS = new Set([
  'if',
  'elseif',
  'else',
  'switch',
  'foreach',
  'for',
  'while',
  'do',
  'until',
  'try',
  'catch',
  'finally',
  'trap',
  'function',
  'filter',
  'workflow',
  'param',
  'begin',
  'process',
  'end',
  'dynamicparam',
  'data',
  'class',
  'enum',
  'using',
  'configuration',
]);

/**
 * The names the PowerShell reading knows as no native program: Windows PowerShell 5.1's aliases and
 * the cmdlets they name (`PS_ALIASES`), and the reader's known cmdlets (`KNOWN_CMDLETS`). Positive
 * knowledge only (every other name is a native program, `docker-compose` and `git-lfs` too); `curl`,
 * `wget`, `sc` and `sort` count as programs, as PowerShell 7 or a program on PATH may run them.
 */
const PS_NON_NATIVE = new Set(
  [...PS_ALIASES.keys(), ...PS_ALIASES.values(), ...KNOWN_CMDLETS].filter(
    (name) => !['curl', 'wget', 'sc', 'sort'].includes(name),
  ),
);

/**
 * PowerShell's approved verbs (`Get-Verb`), for a `Verb-Noun` name: a cmdlet or a function, or a
 * program named like one (the residual of `PS_NON_NATIVE`, measured on the VM: c5/s11).
 */
const PS_VERB = new RegExp(
  '^(?:add|approve|assert|backup|block|build|checkpoint|clear|close|compare|complete|compress|' +
    'confirm|connect|convert|convertfrom|convertto|copy|debug|deny|deploy|disable|disconnect|' +
    'dismount|edit|enable|enter|exit|expand|export|find|format|get|grant|group|hide|import|' +
    'initialize|install|invoke|join|limit|lock|measure|merge|mount|move|new|open|optimize|out|ping|' +
    'pop|protect|publish|push|read|receive|redo|register|remove|rename|repair|request|reset|resize|' +
    'resolve|restart|restore|resume|revoke|save|search|select|send|set|show|skip|split|start|step|' +
    'stop|submit|suspend|switch|sync|test|trace|unblock|undo|uninstall|unlock|unprotect|unpublish|' +
    'unregister|update|use|wait|watch|write)-[a-z]',
);

/**
 * Whether a command word is a bare name: no folder part, none of the suffixes PATHEXT adds, before
 * trailing dots and spaces (`Get-Tar.exe`, `.\Invoke-Build.cmd.` and `C:\tools\Get-Data.exe` name
 * a program, security review of `01b82f9`), and no backtick or quote left in it (fail closed:
 * ``Get-Data.ex`e`` and ``Get-D`ata`` are read as programs, the review's note at `d5d63a2`). Only a
 * bare name can be a cmdlet, an alias, a function or a keyword (`PS_KEYWORDS`, `PS_NON_NATIVE` and
 * `PS_VERB` are tried on bare names only).
 */
const bareName = (word: string): boolean =>
  !/[\\/`'"\u2018-\u201e]/.test(word) && !/\.(?:exe|com|cmd|bat|ps1)[.\s]*$/i.test(word);

/**
 * Whether a command word is no native program for the PowerShell reading's argv (`psArgvs`): a
 * bare name that is a keyword, a known cmdlet or alias, or a `Verb-Noun` name of an approved verb.
 * Every other word is read (over-reading only adds folders).
 */
const psNonNative = (word: string): boolean =>
  bareName(word) &&
  commandNamesOf(word).some(
    (name) => PS_KEYWORDS.has(name) || PS_NON_NATIVE.has(name) || PS_VERB.test(name),
  );

/** Whether a command word names a cmdlet that PowerShell 5.1 has (`Remove-Item`, `gc`): W11. */
export function psCmdletWord(word: string): boolean {
  return (
    bareName(word) &&
    commandNamesOf(word).some((name) => PS_NON_NATIVE.has(name) && name.includes('-'))
  );
}

/**
 * PowerShell's operator tokens, `!` and an array start `@`: exactly these words, which `psScan`
 * may leave first in a command (it ends commands at `(` and `)`), are no program's name.
 */
const PS_OPERATOR = new RegExp(
  '^(?:!|@|-(?:not|bnot|and|or|xor|band|bor|bxor|shl|shr|is|isnot|as|join|f|' +
    '[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|contains|notcontains|in|' +
    'notin|split)))$',
  'i',
);

/** A PowerShell assignment operator (`$x = tar …`): the next word is the command word. */
const PS_ASSIGN = /^(?:[-+*/%]|\?\?)?=$/;

/**
 * The PowerShell reading's argv (the argv model) of one simple command, or undefined when a native
 * program gets an argument the reader cannot resolve to text: a group, `@(…)` or `$(…)` (the
 * command is `grouped`; `('-C')` and `@('-C','sub')` read through the link, VM c5/s11). A script
 * block is no such argument: PowerShell passes `-encodedCommand <base64> -inputFormat xml
 * -outputFormat text` for it (`HEAD@{1}`, `{-C}`: VM c5/s11). Each native program's start gives
 * these argvs, all read (fail closed): its words (quotes removed by `psScan`, backticks removed as
 * PowerShell's escapes, redirections dropped); PowerShell's own arguments (`args`: `"s"u"b"` is `s`
 * and `ub`); both split at commas (an array: 5.1 passes `'-C','sub'` as `-C,sub`, PowerShell 7 is
 * not measured, so the elements are read too); and Windows PowerShell 5.1's command line split as the program splits it: an
 * argument with a space or tab and no `"` wrapped in `"`, nothing escaped (`'x" -C "sub'` reaches
 * tar as `x -C sub`, one argument). A bare cmdlet, alias, `Verb-Noun` name of an approved verb or
 * keyword (`psNonNative`), a unary operator or array start (`-not`, `!`, `@(…)`), an expression
 * statement and a variable's call (`& $tool`) give none (a program named like a cmdlet that is not loaded yet runs
 * instead of it, VM c5/s11: the residual of `PS_NON_NATIVE` and `PS_VERB`). A variable in an argument needs no
 * unknown folders: W4 excludes the command line itself, and a flag changes only its own command's
 * folder.
 */
export function psArgvs(command: SimpleCommand): string[][] | undefined {
  const { words, redirections, starts, grouped, args, expression } = command;
  if (expression) return [];
  const out: string[][] = [];
  for (const { word, from } of starts) {
    if (PS_THEN_COMMAND.has(word.toLowerCase())) continue;
    let at = from - 1;
    if (/^[$[(]/.test(word)) {
      if (!PS_ASSIGN.test(words[from] ?? '') || from + 1 >= words.length) continue;
      at = from + 1;
    }
    // PowerShell's operator tokens (`-not (…)`, `!(…)`, `-bnot`, and after a group `-and (…)`,
    // `-eq (…)`) and an array start (`@(…)`) are no command word, unless `&` calls them; every
    // other word may name a program (`+tar`, quoted paths: security review of `01b82f9`).
    if (words[at - 1] !== '&' && PS_OPERATOR.test(words[at]!)) continue;
    if (psNonNative(words[at]!)) continue;
    if (grouped) return undefined;
    const unescaped = (arg: string): string => arg.replace(/`/g, '');
    const argv = words
      .slice(at)
      .filter((_, k) => !redirections.has(at + k))
      .map(unescaped);
    const split = (args ?? []).map(unescaped);
    const legacy = split.map((arg) => (/[ \t]/.test(arg) && !arg.includes('"') ? `"${arg}"` : arg));
    const commas = (arg: string): string[] => arg.split(',').filter((part) => part !== '');
    out.push(argv, split, argv.flatMap(commas), split.flatMap(commas));
    out.push(...crtArgvs(legacy.join(' ')));
  }
  return out;
}

/**
 * W11 (the argv model): the folders that the folder flags (`folderFlagValue`) give one argv of a
 * Windows reading, or undefined when they are unknown. Each value gets a folder change's checks
 * (`folderTargets`); in the cmd reading the value is the program's final text (`literal`), so only
 * cmd's `%` and `!` and a wildcard make it unknown. A value that starts with a dash is another
 * option (`git diff -C -M`): it is added as it is, as the POSIX reading adds it. One pass (rule 8).
 */
export function argvTargets(
  argv: readonly string[],
  drives: ReadonlySet<string>,
  cmd: boolean,
): string[] | undefined {
  const targets: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const value = folderFlagValue(argv, i);
    if (value === null) return undefined;
    if (value === undefined) continue;
    if (/^[-–—―]/.test(value)) {
      targets.push(value);
      continue;
    }
    const found = folderTargets([value], drives, cmd, cmd);
    if (found === undefined) return undefined;
    targets.push(...found);
  }
  return targets;
}

/**
 * W11 and W13 (§3.2 rule 5): the folders that a command line's Windows readings change to, or
 * undefined when the folders become unknown. Each command start of each reading counts:
 * - a folder change (`FOLDER_CHANGE`, also glued: `cd..`, `cd\ws`, `cd/d X`, and in the cmd reading
 *   `cd^ X` and `cd^,X`) adds its targets (`folderTargets`); with pipeline input or a group or
 *   `@(…)` argument (P-17) it is unknown;
 * - a folder flag (`folderFlagValue`) in an argv of the cmd reading (`cmdArgvs`) or of a native
 *   program of the PowerShell reading (`psArgvs`) adds its value (`argvTargets`);
 * - a bare drive `X:` is unknown;
 * - W13's session state is unknown: `SESSION_STATE`, dot-sourcing (W3's test), the forms of
 *   `changesByArguments`, a word that names the `function:` or `alias:` drive (an item made, set,
 *   copied or renamed there; fail closed for a read too), and an engine call (`ENGINE_CALL`).
 * Rule 8: one start of a simple command reads its arguments (the cut starts of one glued word share
 * them); a second one, which only a cmd `if` chain gives, is unknown (fail closed), so the cost is
 * linear in the line. `drives` are the workspace folders' drive letters (upper case).
 */
export function windowsFolderTargets(
  value: string,
  drives: ReadonlySet<string>,
): string[] | undefined {
  if (ENGINE_CALL.test(value)) return undefined;
  const targets: string[] = [];
  // A `$(…)`'s commands are read as a line of their own too (`"$(cd sub)"` enters `sub`).
  const texts = value.includes('$(') ? subexpressionTexts(value) : [];
  if (texts === undefined) return undefined;
  for (const text of texts) {
    const found = windowsFolderTargets(text, drives);
    if (found === undefined) return undefined;
    targets.push(...found);
  }
  for (const argv of cmdArgvs(value)) {
    const flagged = argvTargets(argv, drives, true);
    if (flagged === undefined) return undefined;
    targets.push(...flagged);
  }
  const ps = psCommands(value);
  for (const command of ps) {
    const argvs = psArgvs(command);
    if (argvs === undefined) return undefined;
    for (const argv of argvs) {
      const flagged = argvTargets(argv, drives, false);
      if (flagged === undefined) return undefined;
      targets.push(...flagged);
    }
  }
  const cmd = cmdCommands(value);
  for (const [index, { words, starts, piped, grouped }] of [...cmd, ...ps].entries()) {
    if (words.some((word) => /(?:^|:)(?:function|alias):/i.test(word))) return undefined;
    let read: string | undefined;
    for (const { word, glued, from } of starts) {
      const unquoted = word.replace(QUOTES, '');
      if (/^[A-Za-z]:$/.test(unquoted)) return undefined;
      let [head, rest] = glued === undefined ? splitGlued(unquoted) : [unquoted, glued];
      // cmd also ends a folder change's name at a caret-escaped space (`cd^ sub` enters `sub`, Z17
      // P-4.w). Only a folder change's: a command path with an escaped space keeps its names (W13).
      const space = index < cmd.length && rest === undefined ? unquoted.search(WHITESPACE) : -1;
      if (space > 0 && commandNamesOf(unquoted.slice(0, space)).some((n) => FOLDER_CHANGE.has(n))) {
        [head, rest] = [
          unquoted.slice(0, space),
          unquoted.slice(space).replace(CMD_SEPARATOR_START, ''),
        ];
      }
      // A PowerShell alias counts as its cmdlet (`mount`, `saps`, `start`).
      const names = commandNamesOf(head!).flatMap((name) => [name, PS_ALIASES.get(name) ?? name]);
      if (unquoted === '.' || names.some((name) => SESSION_STATE.has(name))) return undefined;
      if (!names.some((name) => READS_ARGUMENTS.has(name))) continue;
      const key = `${from}|${rest ?? ''}`;
      if (read !== undefined) {
        if (read === key) continue;
        return undefined;
      }
      read = key;
      const args = [...(rest === undefined ? [] : [rest]), ...words.slice(from)];
      if (changesByArguments(names, args)) return undefined;
      if (!names.some((name) => FOLDER_CHANGE.has(name))) continue;
      if (piped || grouped) return undefined;
      // cmd's folder change skips separators before its target (`cd^,sub`, `cd^=sub` and `cd^;sub`
      // enter `sub`, VM c5/s11), which a glued rest keeps (`,sub`).
      if (index < cmd.length && rest !== undefined && CMD_SEPARATOR_START.test(rest)) {
        args[0] = rest.replace(CMD_SEPARATOR_START, '');
      }
      const found = folderTargets(args, drives, index < cmd.length);
      if (found === undefined) return undefined;
      targets.push(...found);
    }
  }
  return targets;
}

// -------------------------------------------------------------------------------------------------
// W4 (b) and (c): the assignment rule.
// -------------------------------------------------------------------------------------------------

/** W4 (c)'s assignment commands at a command start (W2 names): cmd, PowerShell and POSIX forms. */
const ASSIGNING = new Set([
  'set',
  'set-variable',
  'sv',
  'new-variable',
  'nv',
  'foreach',
  'export',
  'declare',
  'typeset',
  'local',
  'readonly',
  'read',
  'for',
  'getopts',
  'mapfile',
  'readarray',
]);

/**
 * W4 (c)'s common parameters that set a variable: `-OutVariable`, `-PipelineVariable`,
 * `-ErrorVariable`, `-WarningVariable`, `-InformationVariable`, their aliases (`-ov`, `-pv`, `-ev`,
 * `-wv`, `-iv`) and their unique prefixes (from the `v`), `-Name:value` too.
 */
const VARIABLE_PARAMETER =
  /^[-\u2013\u2014\u2015](?:[opewi]v|(?:outv|pipelinev|errorv|warningv|informationv)[a-z]*)(?::|$)/i;

/**
 * W4 (c): whether a command line assigns a variable at a command start of a Windows reading (the
 * PowerShell reading splits the POSIX forms too: `F=x`, `export F=x`, `printf -v F x`): `ASSIGNING`,
 * a start word that is a `$` variable (`$X =`, `$env:X +=`, a scope prefix; fail closed for any
 * statement that starts with one) or a POSIX `NAME=`; `Set-Item`/`New-Item` on `env:` or
 * `variable:` (any word that names those drives, fail closed for a read too); a common variable
 * parameter (`VARIABLE_PARAMETER`); an engine call (`ENGINE_CALL`).
 */
export function assignsVariable(value: string): boolean {
  if (ENGINE_CALL.test(value)) return true;
  for (const { words, starts } of windowsCommands(value)) {
    if (words.some((word) => VARIABLE_PARAMETER.test(word) || /^(?:env|variable):/i.test(word))) {
      return true;
    }
    // `printf -v`, with `-v` anywhere in the simple command (fail closed; linear: rule 8).
    const printfVariable = words.includes('-v');
    for (const { word } of starts) {
      const unquoted = word.replace(QUOTES, '');
      if (unquoted.startsWith('$') || /^\w+=/.test(unquoted)) return true;
      const names = commandNamesOf(word);
      if (names.some((name) => ASSIGNING.has(name))) return true;
      if (printfVariable && names.includes('printf')) return true;
    }
  }
  return false;
}
