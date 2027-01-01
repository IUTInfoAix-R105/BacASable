// exam.js - règles d'un bac à sable d'examen (sans DOM, testé sous Node) : ce que l'on refuse
// avant d'exécuter, et les messages réduits à ceux d'Oracle, sans l'aide des TD.

import { TOKEN_RE } from "./sql-tokens.js";
import { COMMAND_START } from "./session-script.js";

const DDL = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "COMMENT", "GRANT", "REVOKE", "PURGE",
  "ANALYZE", "FLASHBACK"]);
const VIEW = /^(?:CREATE (?:OR REPLACE )?(?:(?:NO )?FORCE )?(?:(?:NON)?EDITIONABLE )?|DROP )VIEW\b/;

const NOT_RUN = " Rien n'a été exécuté.";
const COMMENT = "Les commentaires ne sont pas admis pendant l'examen." + NOT_RUN;
const MISSING = "Il manque un point-virgule : chaque instruction se termine par « ; »." + NOT_RUN;
const ddlMessage = (word, views) => `${word} : la définition de données n'est pas admise pendant l'examen` +
  (views ? ", sauf CREATE VIEW et DROP VIEW." : ".") + NOT_RUN;

// Seul sur sa ligne, « / » termine une instruction sous SQL*Plus.
function aloneOnLine(text, start, end) {
  const before = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  const stop = text.indexOf("\n", end);
  return !before.trim() && !text.slice(end, stop < 0 ? text.length : stop).trim();
}

// Refus d'un texte entier, ou null s'il peut être exécuté. rules.views : CREATE VIEW et DROP VIEW admis.
export function refusal(text, { views = false } = {}) {
  let words = null; // jetons de l'instruction en cours, en majuscules ; null entre deux instructions
  const ddl = () => {
    if (DDL.has(words[0])) return views && VIEW.test(words.slice(0, 7).join(" ")) ? null : ddlMessage(words[0], views);
    // Un bloc PL/SQL peut cacher une définition de données.
    const block = words[0] === "BEGIN" || words[0] === "DECLARE";
    return block && words.includes("EXECUTE") ? ddlMessage("EXECUTE IMMEDIATE", views) : null;
  };
  for (let pos = 0; pos < text.length;) {
    if (!words) {
      const command = COMMAND_START.exec(text.slice(pos)); // SET, PROMPT… : finit avec la ligne
      if (command) {
        if (/^REM/i.test(command[0])) return COMMENT;
        pos += command[0].length;
        continue;
      }
    }
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(text);
    const start = pos;
    pos += m[0].length;
    if (m.groups.ws !== undefined) continue;
    if (m.groups.comment !== undefined) return COMMENT;
    if (m[0] === "/" && aloneOnLine(text, start, pos)) {
      if (words && !["BEGIN", "DECLARE"].includes(words[0])) return ddl() ?? MISSING;
    } else if (m[0] !== ";") {
      (words ??= []).push(m[0].toUpperCase());
      continue;
    } else if (words && ["BEGIN", "DECLARE"].includes(words[0])) {
      words.push(";"); // un bloc va jusqu'à « / » ou à la fin du texte
      continue;
    }
    const refused = words && ddl();
    if (refused) return refused;
    words = null;
  }
  if (!words) return null;
  // Apostrophe ou guillemet non fermé : le « ; » est pris dans le texte, l'erreur d'Oracle le dit mieux.
  const last = words.at(-1);
  const unclosed = /^['"]/.test(last) && (last.length < 2 || last.at(-1) !== last[0]);
  return ddl() ?? (last === ";" || unclosed ? null : MISSING);
}

// Tirets qui font partie du message : dans un nom ou un texte cités, et dans deux erreurs d'Oracle.
const OWN_DASH = /"[^"]*"|following '[^\n]*?'(?= - |\n|$)| - (?:parent key not found|child record found)/g;

// Message d'Oracle seul : « ORA-00904: "X": invalid identifier - vouliez-vous dire Y ? » sans la suite.
// Un message sans code (requête interrompue, construction non simulée) reste entier.
export function oracleOnly(message) {
  if (/^(?:ORA|SP2|PLS)-\d+/.test(message)) {
    const hint = message.replace(OWN_DASH, (own) => "x".repeat(own.length)).indexOf(" - ");
    return hint < 0 ? message : message.slice(0, hint);
  }
  return message.replace(/^(Erreur de syntaxe)[\s\S]*$/, "$1.").replace(/ : vouliez-vous dire [\s\S]*$/, ".");
}
