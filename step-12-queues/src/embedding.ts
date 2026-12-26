// Embeddings without any Cloudflare import, so the Worker, the tests and the
// scripts on your machine (npm run embed, npm run eval:retrieval) share one copy.
//
// An embedding is a list of numbers a model makes from text. Texts with similar
// meaning get lists that point in similar directions. A question and a passage can
// only be compared if the SAME model made both: two models place meanings
// differently, so their numbers mean nothing to each other, even at the same length.

/** The model, on Workers AI. Passages and questions both go through it. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
/** bge-m3 returns 1,024 numbers per text, and the column is vector(1024). */
export const DIMENSIONS = 1024;

/** "bge-m3" (the real model) or "test" (offline, for unit tests and CI). */
export type EmbedderName = "bge-m3" | "test";

/** Turns texts into one vector each, in the same order. */
export type Embedder = (texts: string[]) => Promise<number[][]>;

/**
 * The lowest similarity a passage needs to count as an answer. Below it the search
 * abstains. Each model spreads similarities differently, so each has its own value,
 * chosen with the question set (npm run eval:retrieval) and recorded in NOTES.md.
 */
export const THRESHOLDS: Record<EmbedderName, { policy: number; product: number }> = {
  // bge-m3: answerable questions scored at least 0.598 (npm run eval:retrieval --
  // --sweep, 2026-12-22). The live test in Claude found an off-topic question the set
  // missed ("paid leave on Eid" matched the Ramadan discount rule at 0.532), so it
  // joined the set, and the threshold moved from 0.52 to 0.56, the middle of the gap.
  // Products (evals/products.json, same day): off-topic requests scored up to 0.484
  // (a phone cable matched the dish-washing bar), the weakest right answer 0.540.
  // The old guess, 0.45, let both off-topic requests through; 0.51 sits in the gap.
  "bge-m3": { policy: 0.56, product: 0.51 },
  test: { policy: 0.2, product: 0.1 },
};

/** Fails loudly unless there is one vector per text and each has exactly 1,024 finite numbers. */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`The embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expected} texts.`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Vector ${i} has ${Array.isArray(v) ? v.length : "no"} numbers; the column needs exactly ${DIMENSIONS}.`);
    }
  }
  return vectors as number[][];
}

/** pgvector's text form, "[0.1,0.2,...]", passed as a query parameter and cast with ::vector. */
export function toSqlVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** Cosine similarity: 1 means the same direction, 0 unrelated. pgvector's <=> is 1 minus this. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// ------------------------------------------------------------- the test embedder
//
// Deterministic and offline: the same text always gives the same vector, with no
// network and no Cloudflare login, so tests and CI can run anywhere. It only
// matches WORDS (a word, its plain stem, and a few shared spellings), so it is far
// weaker than bge-m3 at meaning. It is a stand-in for checking code, never a
// measure of the real model: the measured run uses bge-m3.

const STOP = new Set(
  "a an the and or of to in on for at by with from is are was be can i we you our my your it its this that do does did any if what how much many when who which as than then".split(" "),
);

function stem(word: string): string {
  return word.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1");
}

/** FNV-1a: a small, fast hash, the same on every machine. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function testEmbedOne(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    if (STOP.has(word)) continue;
    const s = stem(word);
    const h = hash(s);
    vector[h % DIMENSIONS]! += h & 1 ? 1 : -1;
    // Letter triples catch near-spellings ("refund" and "refunds") a little.
    for (let i = 0; i + 3 <= s.length; i++) {
      const t = hash(`#${s.slice(i, i + 3)}`);
      vector[t % DIMENSIONS]! += (t & 1 ? 1 : -1) * 0.25;
    }
  }
  // A text with no usable words still needs a valid vector: a tiny constant one.
  if (!vector.some((n) => n !== 0)) vector[0] = 1e-6;
  const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  return vector.map((n) => n / norm);
}

export const testEmbed: Embedder = async (texts) => texts.map(testEmbedOne);
