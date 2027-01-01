// answers.js - export, reprise et signature des copies d'examen au format JSON Moodle (sans DOM,
// testé sous Node et partagé entre la page d'examen et scripts/verify-exam-file.mjs).
//
// Format produit : [[{ nomdefamille, prnom, numrodidentification, adressedecourriel, statut,
// commenc, termin, dure, note2000, question1, rponse1, ... }]].
// Le champ numrodidentification porte un jeton compact « base64url(payload).sig » :
// - payload : JSON UTF-8 { groupe, naissance }
// - sig     : HMAC-SHA256 sur (identité + toutes les réponses), avec une clé tirée du code d'examen.

import { normalize as normalizeCode } from "./lock.js";

const SIGNING_DOMAIN = "exam-submission-v1:";
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS_FR = [
  "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const collapseSpaces = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
const pad2 = (n) => String(n).padStart(2, "0");

function stripAccents(text) {
  return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function slugPart(text, { lower = true } = {}) {
  const cleaned = stripAccents(collapseSpaces(text));
  const cased = lower ? cleaned.toLowerCase() : cleaned;
  return cased.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function isValidIsoDate(text) {
  const match = ISO_DATE_RE.exec(text);
  if (!match) return false;
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  if (typeof text !== "string" || !text || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ── Identité étudiante ──────────────────────────────────────────────────────

// Normalise et vérifie les 4 champs d'identité requis ; renvoie null si un champ manque ou est invalide.
export function normalizeStudent(raw) {
  if (!raw || typeof raw !== "object") return null;
  const nom = collapseSpaces(raw.nom).toLocaleUpperCase("fr-FR");
  const prenom = collapseSpaces(raw.prenom);
  const groupe = collapseSpaces(raw.groupe).toLocaleUpperCase("fr-FR");
  const naissance = String(raw.naissance ?? "").trim();
  if (!nom || !prenom || !groupe || !isValidIsoDate(naissance)) return null;
  return { nom, prenom, groupe, naissance };
}

// Compare deux identités étudiantes sans dépendre de la casse ni des espaces superflus.
export function sameStudent(left, right) {
  const a = normalizeStudent(left);
  const b = normalizeStudent(right);
  if (!a || !b) return false;
  const fold = (s) => s.toLocaleLowerCase("fr-FR");
  return fold(a.nom) === fold(b.nom)
    && fold(a.prenom) === fold(b.prenom)
    && fold(a.groupe) === fold(b.groupe)
    && a.naissance === b.naissance;
}

// Clé stable de stockage local propre à un étudiant (évite le mélange de copies sur un poste partagé).
export function studentStorageKey(student) {
  const clean = normalizeStudent(student);
  if (!clean) return "";
  return [slugPart(clean.nom), slugPart(clean.prenom), slugPart(clean.groupe), clean.naissance].join("_");
}

// Adresse AMU déduite du prénom et du nom (ex. « parfait.parfait@etu.univ-amu.fr »).
export function studentEmail(student) {
  const clean = normalizeStudent(student);
  if (!clean) return "";
  const first = slugPart(clean.prenom);
  const last = slugPart(clean.nom);
  return first && last ? `${first}.${last}@etu.univ-amu.fr` : "";
}

// Nom du fichier JSON téléchargé : « NOM-Prenom.json ».
export function submissionFilename(student) {
  const clean = normalizeStudent(student);
  if (!clean) return "copie-examen.json";
  const last = slugPart(clean.nom, { lower: false }).toUpperCase();
  const first = slugPart(clean.prenom, { lower: false });
  const base = [last, first].filter(Boolean).join("-");
  return `${base || "copie-examen"}.json`;
}

// ── Dates et durée au format Moodle ─────────────────────────────────────────

// Format Moodle français : « 2 avril 2026  09:10 » (double espace avant l'heure).
export function formatMoodleDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return `${date.getDate()} ${MONTHS_FR[date.getMonth()]} ${date.getFullYear()}  ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

// Durée écoulée au format Moodle français : « 36 min 36 s », « 1 heure 5 min 12 s », « 42 s ».
export function formatMoodleDuration(startedAt, finishedAt) {
  const startMs = startedAt instanceof Date ? startedAt.getTime() : Number(startedAt);
  const endMs = finishedAt instanceof Date ? finishedAt.getTime() : Number(finishedAt);
  const totalSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts = [];
  if (hours > 0) parts.push(`${hours} heure${hours > 1 ? "s" : ""}`);
  if (minutes > 0) parts.push(`${minutes} min`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} s`);
  return parts.join(" ");
}

// ── Signature HMAC-SHA256 du jeton numrodidentification ─────────────────────

async function signingKeyFromCode(examCode) {
  const normalized = normalizeCode(String(examCode ?? ""));
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(SIGNING_DOMAIN + normalized));
  return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

// Met une réponse SQL sur une seule ligne sans caractères de contrôle (\n, \r, \t…) :
// - hors littéraux entre apostrophes/guillemets : tout espace ou caractère de contrôle
//   est réduit à une seule espace ;
// - dans un littéral ('…' ou "…") : les espaces sont conservées, seuls les caractères
//   de contrôle sont remplacés par une espace.
export function formatSqlAnswer(text) {
  const input = String(text ?? "");
  let out = "";
  let quote = null;
  let pendingSpace = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const code = ch.charCodeAt(0);
    const isControl = code < 0x20 || code === 0x7f;

    if (quote) {
      out += isControl ? " " : ch;
      if (ch === quote) {
        if (input[i + 1] === quote) {
          out += input[++i]; // apostrophe ou guillemet doublé ('l''eau')
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (isControl || /\s/.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }

    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (ch === "'" || ch === '"') quote = ch;
  }

  return out;
}

function canonicalSubmissionData(student, answers) {
  return JSON.stringify({
    v: 1,
    nom: student.nom,
    prenom: student.prenom,
    groupe: student.groupe,
    naissance: student.naissance,
    reponses: answers.map((text) => String(text ?? "")),
  });
}

// Produit le jeton compact « base64url(payload).base64url(hmac) » rangé dans numrodidentification.
export async function signIdentification(student, answers, examCode) {
  const clean = normalizeStudent(student);
  if (!clean) throw new Error("Identité étudiante incomplète.");

  const formattedAnswers = answers.map(formatSqlAnswer);
  const payloadBytes = encoder.encode(JSON.stringify({ groupe: clean.groupe, naissance: clean.naissance }));
  const key = await signingKeyFromCode(examCode);
  const canonical = canonicalSubmissionData(clean, formattedAnswers);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(canonical)));

  return `${toBase64Url(payloadBytes)}.${toBase64Url(signature)}`;
}

// Décode la partie payload d'un jeton « base64url(payload).sig », ou null s'il est mal formé.
export function decodeIdentificationToken(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [payloadB64, signatureB64] = parts;
  const payloadBytes = fromBase64Url(payloadB64);
  const signatureBytes = fromBase64Url(signatureB64);
  if (!payloadBytes || !signatureBytes || signatureBytes.length !== 32) return null;

  let payload;
  try {
    payload = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const groupe = collapseSpaces(payload.groupe).toLocaleUpperCase("fr-FR");
  const naissance = String(payload.naissance ?? "").trim();
  if (!groupe || !isValidIsoDate(naissance)) return null;

  return { groupe, naissance, signatureBytes };
}

// ── Export et lecture du fichier JSON Moodle ────────────────────────────────

// Construit le fichier JSON complet (format Moodle [[{ ... }]]) avec numrodidentification signé.
export async function toExamFile({ student, answers, code, startedAt, finishedAt = new Date() }) {
  const clean = normalizeStudent(student);
  if (!clean) throw new Error("Identité étudiante incomplète.");

  const formattedAnswers = answers.map(formatSqlAnswer);
  const token = await signIdentification(clean, formattedAnswers, code);

  const record = {
    nomdefamille: clean.nom,
    prnom: clean.prenom,
    numrodidentification: token,
    adressedecourriel: studentEmail(clean),
    statut: "Terminée",
    commenc: formatMoodleDate(startedAt),
    termin: formatMoodleDate(finishedAt),
    dure: formatMoodleDuration(startedAt, finishedAt),
    note2000: "Pas encore évalué",
  };
  formattedAnswers.forEach((answer, index) => {
    const num = index + 1;
    record[`question${num}`] = `Q${num}`;
    record[`rponse${num}`] = answer;
  });

  return JSON.stringify([[record]], null, 4) + "\n";
}

// Lit un fichier JSON Moodle sans vérifier la signature ; renvoie null si la structure est invalide.
export function parseExamFile(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? "").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1 || !Array.isArray(parsed[0]) || parsed[0].length !== 1) {
    return null;
  }
  const record = parsed[0][0];
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;

  const answers = [];
  for (let i = 1; Object.prototype.hasOwnProperty.call(record, `rponse${i}`); i++) {
    if (typeof record[`rponse${i}`] !== "string") return null;
    answers.push(record[`rponse${i}`]);
  }
  const allResponseKeys = Object.keys(record).filter((k) => /^rponse\d+$/.test(k));
  if (!answers.length || allResponseKeys.length !== answers.length) return null;

  const decodedToken = decodeIdentificationToken(record.numrodidentification);
  const student = decodedToken
    ? normalizeStudent({
      nom: record.nomdefamille,
      prenom: record.prnom,
      groupe: decodedToken.groupe,
      naissance: decodedToken.naissance,
    })
    : null;

  return { record, answers, decodedToken, student };
}

// Lit un fichier JSON Moodle et vérifie la signature HMAC-SHA256 avec le code d'examen.
export async function verifyExamFile(text, examCode) {
  const parsed = parseExamFile(text);
  if (!parsed) return { ok: false, reason: "format-invalide" };
  if (!parsed.decodedToken || !parsed.student) {
    return { ok: false, reason: "jeton-invalide", record: parsed.record, answers: parsed.answers };
  }

  const key = await signingKeyFromCode(examCode);
  const canonical = canonicalSubmissionData(parsed.student, parsed.answers);
  const expectedSignature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(canonical)));

  if (!equalBytes(parsed.decodedToken.signatureBytes, expectedSignature)) {
    return {
      ok: false,
      reason: "signature-invalide",
      student: parsed.student,
      record: parsed.record,
      answers: parsed.answers,
    };
  }
  return {
    ok: true,
    student: parsed.student,
    answers: parsed.answers,
    record: parsed.record,
  };
}

// « Q4 », « Q4 et Q7 », « Q1, Q4 et Q7 » : numéros (à partir de 0) en toutes lettres.
export function questionList(indexes) {
  const names = indexes.map((i) => `Q${i + 1}`);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} et ${names.at(-1)}`;
}
