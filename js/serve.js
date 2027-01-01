// serve.js - côté exécutant (worker.js) : un espace de travail (workspace.js) piloté par messages.
// config.exam (bac à sable d'examen) : règles d'exam.js, appliquées ici plutôt que dans l'espace de
// travail, qui rejoue aussi le journal des exécutions déjà acceptées.

import { createWorkspace } from "./workspace.js";
import { refusal, oracleOnly } from "./exam.js";

const bare = (item) => (item.error === undefined ? item : { ...item, error: oracleOnly(item.error) });

export function serve(SQL) {
  let workspace = null, exam = null;
  function run(text) {
    const refused = exam && refusal(text, exam);
    if (refused) return [{ sql: text, error: refused, refused: true }];
    const steps = workspace.run(text);
    return exam ? steps.map(bare) : steps;
  }
  return ({ type, text, config, journal }) => {
    let steps;
    if (type === "run") steps = run(text);
    else if (type === "reset") workspace.reset();
    else {
      workspace = createWorkspace(SQL, config);
      exam = config.exam ?? null;
      for (const past of journal) workspace.run(past);
    }
    const tables = workspace.tables();
    return { steps, tables: exam ? tables.map(bare) : tables, schema: workspace.schema() };
  };
}
