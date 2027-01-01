// sandbox.js - page d'un bac à sable : essais libres, en SQL ou en algèbre relationnelle,
// réglée par sandbox.json. L'exécution se fait à part (remote.js) sur une base dont workspace.js garde l'état.

import { connect } from "./remote.js";
import { el, debounce, renderTable, renderSteps, storage, button, zoomButtons, barTitle, reloadNotice } from "./ui.js";
import { load } from "./load.js";
import { createEditor } from "./editor.js";
import { downloadText } from "./store.js";
import { submissionRefusal } from "./exam.js";
import {
  normalizeStudent, sameStudent, studentStorageKey, submissionFilename,
  toExamFile, verifyExamFile, questionList,
} from "./answers.js";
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

const EXAM_FOOTER = "Rien n'est envoyé ni noté ici : « Enregistrer » télécharge vos réponses au format JSON signé, à rendre comme l'indique le sujet. Chaque instruction se " +
  "termine par « ; », sans commentaire. La base garde vos modifications jusqu'à la réinitialisation ou au rechargement de la page.";

// ── Accès à l'examen : identité obligatoire et code du sujet ────────────────

// Identité et code retenus le temps de l'onglet : recharger la page ne les redemande pas.
const kept = {
  get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { sessionStorage.setItem(key, value); } catch { /* stockage refusé */ } },
};

function readKeptStudent(key) {
  const raw = kept.get(key);
  if (!raw) return null;
  try {
    return normalizeStudent(JSON.parse(raw));
  } catch {
    return null;
  }
}

function formField(id, labelText, input) {
  return el("div", { class: "exam-field" }, [
    el("label", { text: labelText, attrs: { for: id } }),
    input,
  ]);
}

// Contenu déchiffré, code saisi et identité de l'étudiant (tous obligatoires dès l'ouverture).
async function askExamAccess(root, config, locked) {
  const codeKey = `bac:${config.id}:code`;
  const studentKey = `bac:${config.id}:student`;
  const knownCode = kept.get(codeKey);
  const knownStudent = readKeptStudent(studentKey);
  const knownContent = knownCode && knownStudent && await unlock(locked, knownCode);
  if (knownContent) return { content: knownContent, code: knownCode, student: knownStudent };

  return new Promise((resolve) => {
    const nomInput = el("input", {
      class: "exam-input",
      attrs: { id: "student-nom", type: "text", autocomplete: "family-name", placeholder: "DUPONT", required: "" },
    });
    const prenomInput = el("input", {
      class: "exam-input",
      attrs: { id: "student-prenom", type: "text", autocomplete: "given-name", placeholder: "Jean", required: "" },
    });
    const groupeInput = el("input", {
      class: "exam-input",
      attrs: { id: "student-groupe", type: "text", autocomplete: "off", placeholder: "ex. G1", required: "" },
    });
    const naissanceInput = el("input", {
      class: "exam-input",
      attrs: { id: "student-naissance", type: "date", autocomplete: "bday", required: "" },
    });
    const codeInput = el("input", {
      class: "code-input",
      attrs: {
        id: "code", type: "text", autocomplete: "off", autocapitalize: "characters",
        spellcheck: "false", placeholder: "XXXX-XXXX-XXXX", "aria-describedby": "code-status", required: "",
      },
    });
    const status = el("p", { class: "code-status", attrs: { id: "code-status", role: "alert" } });
    const open = el("button", { class: "btn btn-run", text: "Ouvrir l'examen", attrs: { type: "submit" } });
    const form = el("form", { class: "panel code-panel", attrs: { novalidate: "" } }, [
      el("h2", { class: "code-title", text: "Identification et code du sujet" }),
      el("p", { class: "code-intro", text: "Renseignez votre identité avant de commencer : elle sera enregistrée et signée dans votre fichier de réponses." }),
      el("div", { class: "exam-grid" }, [
        formField("student-nom", "Nom", nomInput),
        formField("student-prenom", "Prénom", prenomInput),
        formField("student-groupe", "Groupe", groupeInput),
        formField("student-naissance", "Date de naissance", naissanceInput),
      ]),
      formField("code", "Code indiqué sur le sujet", codeInput),
      open,
      status,
    ]);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!nomInput.value.trim()) {
        status.textContent = "Saisissez votre nom de famille.";
        return nomInput.focus();
      }
      if (!prenomInput.value.trim()) {
        status.textContent = "Saisissez votre prénom.";
        return prenomInput.focus();
      }
      if (!groupeInput.value.trim()) {
        status.textContent = "Saisissez votre groupe.";
        return groupeInput.focus();
      }
      const student = normalizeStudent({
        nom: nomInput.value,
        prenom: prenomInput.value,
        groupe: groupeInput.value,
        naissance: naissanceInput.value,
      });
      if (!student) {
        status.textContent = "Indiquez une date de naissance valide.";
        return naissanceInput.focus();
      }
      const { length } = normalize(codeInput.value);
      if (length !== CODE_LENGTH) {
        status.textContent = `Le code a ${CODE_LENGTH} caractères ; vous en avez saisi ${length}.`;
        return codeInput.focus();
      }

      open.disabled = true;
      status.textContent = "Vérification…";
      let found = null, problem = "Code incorrect : vérifiez-le sur le sujet.";
      try {
        found = await unlock(locked, codeInput.value);
      } catch (e) {
        problem = `Le code n'a pas pu être vérifié : ${e.message || e}.`;
      }
      open.disabled = false;
      if (!found) {
        status.textContent = problem;
        return codeInput.select();
      }

      kept.set(codeKey, codeInput.value);
      kept.set(studentKey, JSON.stringify(student));
      resolve({ content: found, code: codeInput.value, student });
    });

    root.replaceChildren(el("div", { class: "page" }, [
      el("header", { class: "bar" }, [barTitle(config.label, config.title)]),
      form,
    ]));
    nomInput.focus();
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

// examSession : { rules, code, student } en mode examen, null dans un bac à sable ordinaire.
function build(root, config, workspace, examSession) {
  const algebra = config.mode === "algebra";
  const exam = examSession !== null;
  const rules = examSession?.rules;
  const key = (item) => `bac:${config.id}:${item}`;
  // Réponses et horodatage cloisonnés par étudiant : évite le mélange de copies sur un poste partagé.
  const workKey = exam
    ? (item) => `bac:${config.id}:${studentStorageKey(examSession.student)}:${item}`
    : key;
  const startedAt = (() => {
    if (!exam) return 0;
    const savedStart = Number(storage.get(workKey("started-at")));
    if (Number.isFinite(savedStart) && savedStart > 0) return savedStart;
    const now = Date.now();
    storage.set(workKey("started-at"), String(now));
    return now;
  })();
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
    let lastTried = null; // texte entier de la dernière exécution (réussie ou en erreur)
    const state = (text) => onState(!text.trim() ? "empty" : text === done ? "done" : "written");
    const wasTried = () => !editor.text().trim() || editor.text() === lastTried;

    const run = () => busy(async () => {
      const part = editor.selection(), text = editor.text();
      const steps = await workspace.run(part ?? text);
      if (part === null) {
        lastTried = steps.length ? text : null;
        done = steps.length && steps.every((s) => s.error === undefined) ? text : null;
      }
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
    return { editor, runButton, result, count, note, wasTried };
  }

  const trail = exam ? questionTrail(rules.questions, (i) => { show(i); current.editor.focus(); }) : null;
  const sheets = exam
    ? Array.from({ length: rules.questions }, (_, i) => createSheet(workKey(`q${i + 1}`), (state) => trail.mark(i, state)))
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
    storage.set(workKey("question"), String(i));
  }

  const extension = exam ? ".json" : (algebra ? ".algebre" : ".sql");
  const picker = el("input", { attrs: { type: "file", accept: exam ? ".json" : `${extension},.txt`, hidden: "" } });
  picker.addEventListener("change", async () => {
    const [file] = picker.files;
    if (!file) return;
    const raw = await file.text();
    picker.value = ""; // permet de reprendre deux fois le même fichier
    if (exam) {
      const verified = await verifyExamFile(raw, examSession.code);
      if (!verified.ok) {
        return alert("Ce fichier ne provient pas de cet examen ou a été modifié en dehors de la page : rien n'a été repris.");
      }
      if (!sameStudent(verified.student, examSession.student)) {
        return alert(`Ce fichier appartient à un autre étudiant (${verified.student.nom} ${verified.student.prenom}) : rien n'a été repris.`);
      }
      return resume(file.name, verified.answers);
    }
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
  async function save() {
    const texts = sheets.map(({ editor }) => editor.text());
    if (!exam) {
      downloadText(config.id + extension, texts[0]);
      return;
    }
    const problems = texts
      .map((text, index) => ({ index, reason: submissionRefusal(text, rules) }))
      .filter(({ reason }) => reason !== null);
    if (problems.length) {
      show(problems[0].index);
      current.editor.focus();
      const details = problems.map(({ index, reason }) => `• Q${index + 1} : ${reason}`).join("\n");
      saved.classList.add("is-error");
      saved.textContent = `Enregistrement refusé (${questionList(problems.map((p) => p.index))}).`;
      alert(`Enregistrement refusé — corrigez les questions suivantes avant d'enregistrer :\n\n${details}`);
      return;
    }
    saved.classList.remove("is-error");
    const untried = sheets.flatMap((sheet, index) => (sheet.wasTried() ? [] : [index]));
    if (untried.length) {
      const list = questionList(untried);
      const message = untried.length === 1
        ? `Attention : la requête ${list} n'a pas été exécutée depuis sa dernière modification.\n\n` +
          "Il est fortement conseillé de l'essayer avec « Exécuter ▶ » avant d'enregistrer.\n\n" +
          "Voulez-vous quand même enregistrer votre fichier maintenant ?"
        : `Attention : les requêtes ${list} n'ont pas été exécutées depuis leur dernière modification.\n\n` +
          "Il est fortement conseillé de les essayer avec « Exécuter ▶ » avant d'enregistrer.\n\n" +
          "Voulez-vous quand même enregistrer votre fichier maintenant ?";
      if (!confirm(message)) {
        show(untried[0]);
        current.editor.focus();
        saved.textContent = `À essayer avant d'enregistrer : ${list}.`;
        return;
      }
    }
    const filename = submissionFilename(examSession.student);
    const json = await toExamFile({
      student: examSession.student,
      answers: texts,
      code: examSession.code,
      startedAt,
      finishedAt: new Date(),
    });
    downloadText(filename, json, "application/json;charset=utf-8");
    const empty = texts.flatMap((text, i) => (!text.trim() ? [i] : []));
    saved.textContent = `Fichier ${filename} enregistré.`
      + (empty.length ? ` Sans réponse : ${questionList(empty)}.` : "")
      + (untried.length ? ` Non essayées : ${questionList(untried)}.` : "");
  }

  const studentBadge = exam
    ? [el("span", {
      class: "student-badge",
      text: `${examSession.student.nom} ${examSession.student.prenom} · ${examSession.student.groupe}`,
      attrs: { title: `Date de naissance : ${examSession.student.naissance}` },
    })]
    : [];

  root.replaceChildren(el("div", { class: "page" }, [
    el("header", { class: "bar" }, [
      barTitle(config.label, config.title), // « R1.05 - Bac à sable »
      el("div", { class: "bar-tools" }, [
        ...studentBadge,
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
  show(Math.min(Number(exam && storage.get(workKey("question"))) || 0, sheets.length - 1));
  current.editor.focus();
}

async function main() {
  const root = document.getElementById("app");
  const loading = () => root.replaceChildren(el("p", { class: "engine-status", text: "Chargement de la base…" }));
  loading();
  let config, remote, examSession = null;
  try {
    config = await (await load("sandbox.json")).json();
    document.title = `${config.label} - ${config.title}`;
    // { dataScript, exam } : le fichier chiffré porte aussi les règles, qui en diraient trop sur le sujet.
    let content;
    if (config.lockFile) {
      const access = await askExamAccess(root, config, await (await load(config.lockFile)).json());
      content = access.content;
      examSession = { rules: content.exam, code: access.code, student: access.student };
    } else {
      content = { dataScript: await (await load(config.dataFile)).text() };
    }
    loading();
    const spawn = () => new Worker("js/worker.js", { name: "serve.js" });
    remote = await connect(spawn, { mode: config.mode, ...content });
  } catch (e) {
    root.replaceChildren(reloadNotice(`La base n'a pas pu être chargée : ${e.message || e}.`));
    return;
  }
  build(root, config, remote, examSession);
}

main();
