import { env } from "cloudflare:workers";
import { DIMENSIONS, EMBEDDING_MODEL, checkVectors, testEmbed, type EmbedderName } from "./embedding";
import { RecoverableError } from "./tool-errors";

// The Worker's embedder: bge-m3 through the AI binding (no API key: the binding
// is the permission), or the test embedder when EMBEDDER is "test", which only the
// test config sets. Passages and questions always go through the same one.

/** Workers AI takes at most this many texts in one call. */
const BATCH = 50;

export function embedderName(): EmbedderName {
  // A string, not the config's literal type: the test config overrides it.
  return (env.EMBEDDER as string) === "test" ? "test" : "bge-m3";
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (embedderName() === "test") return checkVectors(await testEmbed(texts), texts.length);
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    let answer: { data?: unknown; shape?: number[] };
    try {
      answer = (await env.AI.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown; shape?: number[] };
    } catch (error) {
      // Its own log line, so a model failure is never mistaken for a database one.
      // Step 16: the error's name only, never its message, which could quote the text
      // that was being embedded (a user's question, a policy rule).
      console.error(JSON.stringify({ event: "embedding_error", model: EMBEDDING_MODEL, error: (error as Error)?.name ?? "unknown" }));
      throw new RecoverableError("Search by meaning isn't available just now: the embedding model didn't answer. Nothing was changed. Try again in a minute.");
    }
    // The shape says [texts, numbers per text]; check it as well as the data.
    if (answer.shape && answer.shape[1] !== DIMENSIONS) throw new Error(`${EMBEDDING_MODEL} returned ${answer.shape[1]} numbers per text, not ${DIMENSIONS}.`);
    vectors.push(...checkVectors(answer.data, batch.length));
  }
  return vectors;
}
