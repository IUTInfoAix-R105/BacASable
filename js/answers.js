// answers.js - réponses d'un examen, une par question, dans un seul fichier .sql (sans DOM, testé
// sous Node). Chaque réponse suit une ligne « -- Q3 », que la page écrit et relit elle-même.

const EMPTY = "-- (sans réponse)";

export function toFile(answers) {
  return answers.map((text, i) => `-- Q${i + 1}\n${text.trim() || EMPTY}\n`).join("\n");
}

// Réponses d'un fichier écrit par toFile, ou null si ce n'en est pas un. Les repères sont cherchés
// dans l'ordre : une ligne « -- Q9 » au milieu de Q2 fait partie de la réponse.
export function fromFile(text) {
  const answers = [];
  let current = null; // lignes de la réponse en cours
  for (const line of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    if (line.trimEnd() === `-- Q${answers.length + 1}`) answers.push(current = []);
    else if (current) current.push(line);
    else if (line.trim()) return null;
  }
  if (!answers.length) return null;
  return answers.map((lines) => lines.join("\n").trim()).map((answer) => (answer === EMPTY ? "" : answer));
}

// « Q4 », « Q4 et Q7 », « Q1, Q4 et Q7 » : numéros (à partir de 0) en toutes lettres.
export function questionList(indexes) {
  const names = indexes.map((i) => `Q${i + 1}`);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} et ${names.at(-1)}`;
}
