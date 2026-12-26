// Embeddings from your machine, for `npm run embed` and `npm run eval:retrieval`.
// The Worker uses its AI binding instead (src/ai.ts); this calls the same model
// through Cloudflare's REST API, so passages and questions match.
//
// It needs, in the git-ignored file .env.workers-ai:
//   CLOUDFLARE_ACCOUNT_ID=<your account ID>
//   WORKERS_AI_API_TOKEN=<a token with only "Workers AI: Read">
// The token is NOT called CLOUDFLARE_API_TOKEN on purpose: cf would find a variable
// with that name and use it for deploys too.

import { EMBEDDING_MODEL, checkVectors, type Embedder } from "../src/embedding.ts";

const BATCH = 50;

export function workersAiEmbedder(env: Record<string, string | undefined> = process.env): Embedder {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.WORKERS_AI_API_TOKEN;
  if (!account || !/^[0-9a-f]{32}$/.test(account) || !token || token.includes("replace-me")) {
    throw new Error("Put CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.workers-ai (see .env.example).");
  }
  return async (texts) => {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      // Only the status: an error body could echo the request.
      if (!response.ok) throw new Error(`Workers AI answered HTTP ${response.status}. Check the account ID and that the token has Workers AI: Read.`);
      const body = (await response.json()) as { result?: { data?: unknown } };
      vectors.push(...checkVectors(body.result?.data, batch.length));
    }
    return vectors;
  };
}
