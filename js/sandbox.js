// sandbox.js - page d'un bac à sable : essais libres, en SQL ou en algèbre relationnelle,
// réglée par sandbox.json. L'exécution se fait à part (remote.js) sur une base dont workspace.js garde l'état.

import { connect } from "./remote.js";
import { el, debounce, renderTable, renderSteps, storage, button, zoomButtons, barTitle, reloadNotice } from "./ui.js";
import { load } from "./load.js";
import { createEditor } from "./editor.js";
import { downloadText } from "./store.js";
import { refusal } from "./exam.js";
import { toFile, fromFile, questionList } from "./answers.js";
import { unlock, normalize, CODE_LENGTH } from "./lock.js";

function panel(cls, title, aside, body) {
  return el("section", { class: `panel ${cls}` }, [
    el("div", { class: "panel-head" }, [el("h2", { text: title }), ...aside]), ...body]);
}

const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;

function errorBox(text) { return el("div", { class: "sql-error", text }); }

// ── Tables de la base ───────────────────────────────────────────────────────

// Colonnes en notation du cours : clé primaire soulignée, clé étrangère suivie de « # ».
function columnsNode(table) {
  const node = el("span", { class: "table-cols" });
  table.cols.forEach((name, i) => {
    if (i) node.append(", ");
    const text = name + (table.foreign.includes(name) ? "#" : "");
    node.append(table.primary.includes(name) ? el("u", { text }) : text);
  });
  return node;
}

function tablesPanel(workspace, key, actions) {
  const list = el("div", { class: "tables-list" });
  const open = new Set(); // tables dépliées, conservées d'une exécution à l'autre
  function refresh() {
    list.replaceChildren(...workspace.tables().map((t) => {
      const details = el("details", { class: "table-item", attrs: open.has(t.name) ? { open: "" } : {} });
      details.append(
        el("summary", {}, [
          el("span", { class: "table-head" }, [
            el("span", { text: t.name }),
            el("span", { class: "table-count", text: (t.kind === "view" ? "vue, " : "") + (t.count === null ? `plus de ${t.rows.length} lignes` : plural(t.count, "ligne")) }),
          ]),
          columnsNode(t),
        ]),
        ...(t.error ? [errorBox(t.error)] : [renderTable(t)]),
        ...(t.count === null || t.rows.length < t.count
          ? [el("p", { class: "panel-note", text: `${t.rows.length} premières lignes` + (t.count === null ? "." : ` sur ${t.count}.`) })] : []));
      details.addEventListener("toggle", () => { if (details.open) open.add(t.name); else open.delete(t.name); });
      return details;
    }));
  }
  refresh();
  const tools = el("div", { class: "panel-tools" }, actions);
  const node = panel("sandbox-tables", "Tables", [tools], [list]);
  tools.append(collapseToggle(node, key));
  return { node, refresh };
}

// Replie le panneau des tables en une bande, ou le déplie ; le choix est gardé d'une visite à l'autre.
function collapseToggle(node, key) {
  const toggle = button("", () => {
    const collapsed = !node.classList.contains("collapsed");
    show(collapsed);
    storage.set(key, collapsed ? "1" : "0");
  }, "btn-collapse");
  function show(collapsed) {
    node.classList.toggle("collapsed", collapsed);
    toggle.textContent = collapsed ? "Afficher les tables" : "Masquer";
    toggle.setAttribute("aria-label", collapsed ? "Afficher les tables" : "Masquer les tables");
    toggle.setAttribute("aria-expanded", String(!collapsed));
  }
  show(storage.get(key) === "1");
  return toggle;
}

const EXAM_FOOTER = "Rien n'est envoyé ni noté ici : « Enregistrer » réunit vos réponses dans un fichier, à rendre comme l'indique le sujet. Chaque instruction se " +
  "termine par « ; », sans commentaire. La base garde vos modifications jusqu'à la réinitialisation ou au rechargement de la page.";

// ── Code du sujet (bac à sable d'examen) ────────────────────────────────────

// Code retenu le temps de l'onglet : recharger la page ne le redemande pas.
const kept = {
  get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { sessionStorage.setItem(key, value); } catch { /* stockage refusé */ } },
};

// Contenu déchiffré, une fois le bon code saisi.
async function askCode(root, config, locked) {
  const key = `bac:${config.id}:code`;
  const known = kept.get(key);
  const content = known && await unlock(locked, known);
  if (content) return content;
  return new Promise((resolve) => {
    const input = el("input", { class: "code-input", attrs: { id: "code", type: "text", autocomplete: "off", autocapitalize: "characters",
      spellcheck: "false", placeholder: "XXXX-XXXX-XXXX", "aria-describedby": "code-status" } });
    const status = el("p", { class: "code-status", attrs: { id: "code-status", role: "alert" } });
    const open = el("button", { class: "btn btn-run", text: "Ouvrir", attrs: { type: "submit" } });
    const form = el("form", { class: "panel code-panel" }, [
      el("label", { text: "Code indiqué sur le sujet", attrs: { for: "code" } }), input, open, status]);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const { length } = normalize(input.value);
      if (length !== CODE_LENGTH) {
        status.textContent = `Le code a ${CODE_LENGTH} caractères ; vous en avez saisi ${length}.`;
        return input.focus();
      }
      open.disabled = true;
      status.textContent = "Vérification…";
      let found = null, problem = "Code incorrect : vérifiez-le sur le sujet.";
      try {
        found = await unlock(locked, input.value);
      } catch (e) {
        problem = `Le code n'a pas pu être vérifié : ${e.message || e}.`;
      }
      open.disabled = false;
      if (!found) {
        status.textContent = problem;
        return input.select();
      }
      kept.set(key, input.value);
      resolve(found);
    });
    root.replaceChildren(el("div", { class: "page" }, [
      el("header", { class: "bar" }, [barTitle(config.label, config.title)]), form]));
    input.focus();
  });
}

// ── Page ────────────────────────────────────────────────────────────────────

// Fil des questions d'un examen, en pastilles numérotées ; un clic ouvre la question.
function questionTrail(count, open) {
  const steps = Array.from({ length: count }, (_, i) => button(String(i + 1), () => open(i), "trail-step"));
  const node = el("nav", { class: "trail", attrs: { "aria-label": "Questions" } }, [
    el("h2", { text: "Question" }),
    el("ol", {}, steps.map((step) => el("li", {}, [step])))]);
  // state : "empty", "written" ou "done" (dernière exécution sans erreur, texte inchangé depuis).
  function mark(i, state) {
    const label = { empty: "sans réponse", written: "réponse saisie", done: "exécutée sans erreur, ce qui ne veut pas dire que la réponse est juste" }[state];
    steps[i].dataset.state = state;
    steps[i].title = `Question ${i + 1} : ${label}`;
    steps[i].setAttribute("aria-label", steps[i].title);
  }
  const select = (i) => steps.forEach((step, k) => {
    if (k === i) step.setAttribute("aria-current", "step"); else step.removeAttribute("aria-current");
  });
  return { node, mark, select };
}

// rules : règles d'un examen ({ views, questions }), absentes d'un bac à sable ordinaire.
function build(root, config, workspace, rules) {
  const algebra = config.mode === "algebra";
  const exam = config.lockFile !== undefined;
  const key = (item) => `bac:${config.id}:${item}`;
  const EMPTY = `Le résultat de ${algebra ? "votre expression" : "vos instructions"} s'affiche ici.`;

  const tables = tablesPanel(workspace, key("tables-hidden"), algebra ? [] : [button("Réinitialiser la base", () => busy(async () => {
    await workspace.reset();
    tables.refresh();
    current.note("La base est revenue à ses données de départ.");
  }))]);

  // Une seule exécution à la fois ; l'attente n'est signalée que si elle se remarque.
  let running = null; // la feuille dont l'exécution est en cours
  async function busy(action) {
    if (running) {
      if (running !== current) current.note("L'exécution d'une autre question n'est pas terminée : réessayez dans quelques secondes.");
      return;
    }
    running = current;
    const { note, count, result } = current; // le résultat va à la question lancée, même si l'on en change
    const slow = setTimeout(() => note("Exécution en cours…"), 300);
    try {
      await action();
    } catch (e) {
      count.textContent = "";
      result.replaceChildren(errorBox(`${e.message || e} - Rechargez la page.`));
    } finally {
      clearTimeout(slow);
      running = null;
    }
  }

  // Une feuille : un éditeur et son résultat. Il y en a une par question d'examen, une seule sinon ;
  // chacune garde ainsi son historique d'annulation, son résultat et son bouton.
  function createSheet(textKey, onState = () => {}) {
    const result = el("div", { class: "q-result result-body", attrs: { "aria-live": "polite" } });
    const count = el("span", { class: "panel-note" });
    const note = (text) => { count.textContent = ""; result.replaceChildren(el("p", { class: "result-empty", text })); };
    let done = null; // texte entier de la dernière exécution sans erreur
    const state = (text) => onState(!text.trim() ? "empty" : text === done ? "done" : "written");

    const run = () => busy(async () => {
      const part = editor.selection(), text = editor.text();
      const steps = await workspace.run(part ?? text);
      if (part === null) done = steps.length && steps.every((s) => s.error === undefined) ? text : null;
      state(editor.text());
      if (!steps.length) return note(EMPTY);
      const [step] = steps;
      count.textContent = steps.length > 1 ? plural(steps.length, "instruction") : step.rows ? plural(step.rows.length, "ligne") : "";
      // Une seule instruction : son résultat suffit, sans la répéter.
      if (steps.length > 1) result.replaceChildren(renderSteps(steps));
      else if (step.error !== undefined) result.replaceChildren(errorBox(step.error));
      else if (step.rows) result.replaceChildren(renderTable(step));
      else result.replaceChildren(renderSteps(steps)); // « ✓ INSERT … »
      result.scrollTop = 0;
      if (!algebra) tables.refresh(); // en algèbre, les données ne changent jamais
    });
    // Texte gardé d'une visite à l'autre : 400 ms après la dernière frappe, et à la fermeture.
    const save = (text) => storage.set(textKey, text);
    const saveSoon = debounce(save, 400);
    const runButton = button("Exécuter ▶", () => run(), "btn-run");
    const editor = createEditor({
      mode: config.mode, text: storage.get(textKey) || "", rows: 8,
      getSchema: exam ? null : workspace.schema, // examen : pas de complétion
      label: algebra ? "Expression algébrique" : "Instructions SQL",
      // Une phrase, pas du code : une requête en grisé ressemble à une suggestion à valider par Tab.
      placeholder: algebra ? "Écrivez votre expression algébrique ici…" : "Écrivez vos instructions SQL ici…",
      onChange: (text) => { saveSoon(text); state(text); }, onRun: run, runButton,
    });
    window.addEventListener("pagehide", () => save(editor.text()));
    note(EMPTY);
    state(editor.text());
    return { editor, runButton, result, count, note };
  }

  const trail = exam ? questionTrail(rules.questions, (i) => { show(i); current.editor.focus(); }) : null;
  const sheets = exam
    ? Array.from({ length: rules.questions }, (_, i) => createSheet(key(`q${i + 1}`), (state) => trail.mark(i, state)))
    : [createSheet(key("text"))];
  let current = sheets[0];
  const editorSlot = el("div"), runSlot = el("div", { class: "run-tools" });
  const resultSlot = el("div", { class: "result-slot" }), countSlot = el("span");
  const resultPanel = panel("result-panel", "Résultat", [countSlot], [resultSlot]);
  function show(i) {
    current = sheets[i];
    editorSlot.replaceChildren(current.editor.node);
    // Le fil prend la place du rappel du raccourci, qui passe dans l'infobulle.
    if (exam) current.runButton.title = "Ctrl/Cmd + Entrée";
    runSlot.replaceChildren(...(exam ? [] : [el("span", { class: "run-hint", text: "Ctrl/Cmd + Entrée" })]), current.runButton);
    resultSlot.replaceChildren(current.result);
    countSlot.replaceChildren(current.count);
    if (!exam) return;
    trail.select(i);
    resultPanel.querySelector("h2").textContent = `Résultat de la question ${i + 1}`;
    storage.set(key("question"), String(i));
  }

  const extension = algebra ? ".algebre" : ".sql";
  const picker = el("input", { attrs: { type: "file", accept: `${extension},.txt`, hidden: "" } });
  picker.addEventListener("change", async () => {
    const [file] = picker.files;
    if (!file) return;
    const raw = await file.text();
    picker.value = ""; // permet de reprendre deux fois le même fichier
    const answers = exam ? fromFile(raw) : null;
    if (answers) return resume(file.name, answers);
    const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
    const { editor } = current;
    if (editor.text().trim() && !confirm(`Remplacer le texte de l'éditeur par « ${file.name} » ?`)) return;
    editor.setText(text);
  });

  // Fichier d'un examen : chaque réponse revient à sa question.
  function resume(name, answers) {
    if (answers.length !== sheets.length) {
      return alert(`« ${name} » a ${plural(answers.length, "question")}, cet examen en a ${sheets.length} : rien n'a été repris.`);
    }
    if (sheets.some(({ editor }) => editor.text().trim()) && !confirm(`Remplacer toutes vos réponses par celles de « ${name} » ?`)) return;
    const back = sheets.indexOf(current);
    // L'éditeur n'écrit que dans une zone affichée (insertText) : chaque question l'est un instant.
    answers.forEach((text, i) => { show(i); if (sheets[i].editor.text() !== text) sheets[i].editor.setText(text); });
    show(back);
  }

  const editorPanel = panel("editor-panel", algebra ? "Expression" : "Instructions", [runSlot], [editorSlot]);
  if (exam) editorPanel.querySelector(".panel-head > h2").replaceWith(trail.node);

  const saved = el("span", { class: "saved-note", attrs: { role: "status" } });
  function save() {
    const texts = sheets.map(({ editor }) => editor.text());
    downloadText(config.id + extension, exam ? toFile(texts) : texts[0]);
    if (!exam) return;
    const where = (test) => texts.flatMap((text, i) => (test(text) ? [i] : []));
    const empty = where((text) => !text.trim()), refused = where((text) => refusal(text, rules));
    saved.textContent = "Fichier enregistré." + (empty.length ? ` Sans réponse : ${questionList(empty)}.` : "") +
      (refused.length ? ` À revoir (« ; », commentaire ou LDD) : ${questionList(refused)}.` : "");
  }

  root.replaceChildren(el("div", { class: "page" }, [
    el("header", { class: "bar" }, [
      barTitle(config.label, config.title), // « R1.05 - Bac à sable »
      el("div", { class: "bar-tools" }, [
        saved,
        zoomButtons(key("zoom")),
        button("Enregistrer", save),
        button("Reprendre un fichier", () => picker.click()),
        picker,
      ]),
    ]),
    el("div", { class: "sandbox" }, [
      el("main", { class: "sandbox-work" }, [
        editorPanel,
        resultPanel,
      ]),
      tables.node,
    ]),
    el("footer", { class: "sandbox-footer", text: exam ? EXAM_FOOTER : (algebra
      ? "Essais libres : rien n'est noté ni envoyé."
      : "Essais libres : rien n'est noté ni envoyé. La base garde vos modifications jusqu'à la réinitialisation ou au rechargement de la page.")
      + " Base des cours de Mickaël Martin-Nevot. Contenu sous licence CC BY-NC-SA." }),
  ]));
  show(Math.min(Number(exam && storage.get(key("question"))) || 0, sheets.length - 1));
  current.editor.focus();
}

async function main() {
  const root = document.getElementById("app");
  const loading = () => root.replaceChildren(el("p", { class: "engine-status", text: "Chargement de la base…" }));
  loading();
  let config, remote, rules;
  try {
    config = await (await load("sandbox.json")).json();
    document.title = `${config.label} - ${config.title}`;
    // { dataScript, exam } : le fichier chiffré porte aussi les règles, qui en diraient trop sur le sujet.
    const content = config.lockFile
      ? await askCode(root, config, await (await load(config.lockFile)).json())
      : { dataScript: await (await load(config.dataFile)).text() };
    rules = content.exam;
    loading();
    const spawn = () => new Worker("js/worker.js", { name: "serve.js" });
    remote = await connect(spawn, { mode: config.mode, ...content });
  } catch (e) {
    root.replaceChildren(reloadNotice(`La base n'a pas pu être chargée : ${e.message || e}.`));
    return;
  }
  build(root, config, remote, rules);
}

main();
