/**
 * Split a MySQL script into single statements, so it can be run over a
 * connection without `multipleStatements` (one statement per round trip,
 * errors point at the statement that failed).
 *
 * Understands:
 * - `;` outside quotes ('...', "...", `...`) and comments (-- , #, /* *\/);
 * - compound bodies: `CREATE TRIGGER ... BEGIN ... END` (nested BEGIN/END,
 *   CASE ... END, END IF / END WHILE / END LOOP / END REPEAT) stay together;
 * - an explicit `-- @statement` line, which always ends the current statement;
 * - `DELIMITER xx` lines (mysql CLI style), for scripts written for the CLI.
 *
 * Comments are kept inside statements (MySQL ignores them); statements that
 * are only comments/whitespace are dropped.
 */
export function splitSqlStatements(script: string): string[] {
  const statements: string[] = [];
  const src = script.replace(/\r\n/g, "\n");
  let delimiter = ";";
  let current = "";
  // Open compound constructs: "B" = BEGIN block, "C" = CASE.
  const stack: ("B" | "C")[] = [];
  let i = 0;

  const flush = () => {
    const text = current.trim();
    if (text && stripComments(text).trim()) statements.push(text);
    current = "";
    stack.length = 0;
  };
  const atLineStart = () => i === 0 || src[i - 1] === "\n";

  while (i < src.length) {
    const ch = src[i];

    if (atLineStart()) {
      const lineEnd = src.indexOf("\n", i) === -1 ? src.length : src.indexOf("\n", i);
      const line = src.slice(i, lineEnd);
      if (/^\s*--\s*@statement\b/i.test(line)) {
        flush();
        i = lineEnd + 1;
        continue;
      }
      const delim = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line);
      if (delim) {
        flush();
        delimiter = delim[1];
        i = lineEnd + 1;
        continue;
      }
    }

    // Comments.
    if ((ch === "-" && src[i + 1] === "-" && (i + 2 >= src.length || /\s/.test(src[i + 2]))) || ch === "#") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      current += src.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      current += src.slice(i, stop);
      i = stop;
      continue;
    }

    // Quoted strings / identifiers.
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\" && ch !== "`") { j += 2; continue; }
        if (src[j] === ch) {
          if (src[j + 1] === ch) { j += 2; continue; } // doubled quote
          break;
        }
        j++;
      }
      current += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }

    // Custom delimiter (DELIMITER $$ ...): split only on it.
    if (delimiter !== ";") {
      if (src.startsWith(delimiter, i)) {
        flush();
        i += delimiter.length;
        continue;
      }
      current += ch;
      i++;
      continue;
    }

    // Keywords that open/close compound constructs.
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j).toUpperCase();
      if (word === "BEGIN") {
        // `BEGIN;` / `BEGIN WORK` start a transaction, not a block.
        const rest = src.slice(j).replace(/^\s+/, "");
        if (!(rest.startsWith(";") || /^WORK\b/i.test(rest) || rest === "")) stack.push("B");
      } else if (word === "CASE") {
        // `END CASE` closes a CASE statement: handled below, not a new CASE.
        if (!/END\s*$/i.test(current)) stack.push("C");
      } else if (word === "END") {
        const next = /^\s*([A-Za-z_]+)/.exec(src.slice(j))?.[1]?.toUpperCase();
        if (!next || !["IF", "WHILE", "LOOP", "REPEAT"].includes(next)) stack.pop();
      }
      current += src.slice(i, j);
      i = j;
      continue;
    }

    if (ch === ";" && stack.length === 0) {
      flush();
      i++;
      continue;
    }

    current += ch;
    i++;
  }
  flush();
  return statements;
}

/** Remove comments (for the "is this statement empty?" check only). */
function stripComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|\n)\s*(--\s|#)[^\n]*/g, "\n")
    .replace(/--(\s[^\n]*)?$/gm, "");
}
