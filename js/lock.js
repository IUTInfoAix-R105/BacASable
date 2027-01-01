// lock.js - contenu chiffré d'un bac à sable d'examen : lisible avec le code du sujet seulement.
// Commun à la page et à scripts/lock-exam.mjs. AES-GCM refuse un mauvais code ; la clé est tirée du
// code par PBKDF2, lent à dessein : le fichier est public, on peut y essayer des codes hors ligne.

const ITERATIONS = 600000;
const BLOCK = 65536; // taille arrondie : elle ne dit rien du contenu
export const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sans 0/O, 1/I/L
export const CODE_LENGTH = 12;

const toBase64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// Espaces, tirets et casse sont sans importance : le code est recopié depuis une feuille.
export const normalize = (code) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function randomCode() {
  const out = [];
  while (out.length < CODE_LENGTH) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < 256 - (256 % ALPHABET.length)) out.push(ALPHABET[byte % ALPHABET.length]); // tirage uniforme
  }
  return out.join("").replace(/.{4}(?=.)/g, "$&-");
}

async function keyOf(code, salt, iterations) {
  const secret = await crypto.subtle.importKey("raw", new TextEncoder().encode(normalize(code)), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, secret,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function lock(content, code) {
  const bytes = new TextEncoder().encode(JSON.stringify(content));
  const padded = new Uint8Array(Math.ceil(bytes.length / BLOCK) * BLOCK).fill(32); // blancs : JSON les ignore
  padded.set(bytes);
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(code, salt, ITERATIONS), padded);
  return { iterations: ITERATIONS, salt: toBase64(salt), iv: toBase64(iv), data: toBase64(new Uint8Array(data)) };
}

// Contenu en clair, ou null si le code n'est pas le bon.
export async function unlock({ iterations, salt, iv, data }, code) {
  const key = await keyOf(code, fromBase64(salt), iterations);
  let bytes;
  try {
    bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, key, fromBase64(data));
  } catch {
    return null;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}
