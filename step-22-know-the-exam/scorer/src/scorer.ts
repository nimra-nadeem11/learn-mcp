import { z } from "zod";

// The guide's weight for each domain, in percent (CCDV-F exam guide v1.1,
// as listed in docs/ccdv-f-skills-map.md).
export const DOMAIN_WEIGHTS: Record<number, number> = { 1: 17, 2: 20, 3: 8, 4: 10, 5: 12, 6: 15, 7: 8, 8: 10 };

const Letter = z.enum(["A", "B", "C", "D"]);
type Letter = z.infer<typeof Letter>;

// One "N L" pair from my answer line, such as "3 B".
const AnswerPair = z.object({
  number: z.number().int().min(1).max(15),
  letter: Letter,
});

const Step = z.number().int().min(1).max(21);

export type AnswerKey = {
  step: number;
  number: number;
  letter: Letter;
  domain: number;
  domainName: string;
  objective: string;
  objectiveName: string;
  lessonTitle: string;
  lessonUrl: string;
};

// The answer lines look like:
// **3. B.** Why ... *Domain 8, Tools and MCP (8.1 Tool Design ...). Read:* [17.2 ...](https://...)
const KEY_LINE = /^\*\*(\d+)\. ([A-D])\.\*\*/;
const DOMAIN_PART = /Domain ([1-8]), ([^(]+?) \(([1-8]\.[1-9]) ([^)]+)\)/;
const READ_PART = /Read:\*? ?\[([^\]]+)\]\(([^)]+)\)/;

/** Reads the answer keys from one step README's "### Answers" section only. */
export function parseAnswerKeys(readme: string, step: number): AnswerKey[] {
  const start = readme.indexOf("### Answers");
  if (start === -1) throw new Error(`step ${step}: no "### Answers" section`);
  const end = readme.indexOf("\n## ", start);
  const section = readme.slice(start, end === -1 ? undefined : end);

  const keys: AnswerKey[] = [];
  for (const line of section.split(/\r?\n/)) {
    const head = KEY_LINE.exec(line);
    if (!head) continue;
    const domain = DOMAIN_PART.exec(line);
    const read = READ_PART.exec(line);
    if (!domain || !read) {
      // Fail loudly: a key we can't read would quietly change every score.
      throw new Error(`step ${step}, answer ${head[1]}: can't find its domain, objective or book link`);
    }
    keys.push({
      step,
      number: Number(head[1]),
      letter: Letter.parse(head[2]),
      domain: Number(domain[1]),
      domainName: domain[2].trim(),
      objective: domain[3],
      objectiveName: domain[4].trim(),
      lessonTitle: read[1],
      lessonUrl: read[2],
    });
  }
  return keys;
}

/** step -> (question number -> my letter). A step with an empty line is left out. */
export type Answers = Map<number, Map<number, Letter>>;

/** Reads practice-answers.md: lines like "05: 1 B, 2 D, 3 A". Other lines are ignored. */
export function parseAnswerFile(text: string): Answers {
  const answers: Answers = new Map();
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    const m = /^(\d{1,2}):\s*(.*)$/.exec(line);
    if (!m) return;
    const where = `line ${i + 1} ("${line}")`;

    const step = Step.safeParse(Number(m[1]));
    if (!step.success) throw new Error(`${where}: step must be 1 to 21`);
    if (m[2].trim() === "") return;

    const mine = new Map<number, Letter>();
    for (const part of m[2].split(",").map((p) => p.trim()).filter(Boolean)) {
      const pm = /^(\d+)\s+([A-Za-z])$/.exec(part);
      const pair = AnswerPair.safeParse(pm ? { number: Number(pm[1]), letter: pm[2] } : {});
      if (!pair.success) {
        throw new Error(`${where}: "${part}" is not a question 1 to 15 and a letter A to D`);
      }
      if (mine.has(pair.data.number)) throw new Error(`${where}: question ${pair.data.number} is answered twice`);
      mine.set(pair.data.number, pair.data.letter);
    }
    if (answers.has(step.data)) throw new Error(`${where}: step ${step.data} has two lines`);
    answers.set(step.data, mine);
  });
  return answers;
}

export type Tally = { answered: number; right: number };
export type Missed = { step: number; number: number; objective: string; lessonTitle: string; lessonUrl: string };

export type Result = {
  byStep: Array<{ step: number; answered: number; right: number; total: number }>;
  byDomain: Array<Tally & { domain: number; name: string; weight: number }>;
  byObjective: Array<Tally & { objective: string; name: string }>;
  missed: Missed[];
  unanswered: number;
};

/** Marks every key against my answers. */
export function scoreAll(keys: AnswerKey[], answers: Answers): Result {
  const steps = new Map<number, { answered: number; right: number; total: number }>();
  const domains = new Map<number, Tally & { name: string }>();
  const objectives = new Map<string, Tally & { name: string }>();
  const missed: Missed[] = [];
  let unanswered = 0;

  for (const k of keys) {
    const s = steps.get(k.step) ?? { answered: 0, right: 0, total: 0 };
    s.total++;
    steps.set(k.step, s);

    const mine = answers.get(k.step)?.get(k.number);
    if (mine === undefined) {
      unanswered++;
      continue;
    }
    const right = mine === k.letter;
    const d = domains.get(k.domain) ?? { answered: 0, right: 0, name: k.domainName };
    const o = objectives.get(k.objective) ?? { answered: 0, right: 0, name: k.objectiveName };
    for (const t of [s, d, o]) {
      t.answered++;
      if (right) t.right++;
    }
    domains.set(k.domain, d);
    objectives.set(k.objective, o);
    if (!right) {
      missed.push({ step: k.step, number: k.number, objective: k.objective, lessonTitle: k.lessonTitle, lessonUrl: k.lessonUrl });
    }
  }

  return {
    byStep: [...steps].sort((a, b) => a[0] - b[0]).map(([step, t]) => ({ step, ...t })),
    byDomain: [...domains]
      .sort((a, b) => a[0] - b[0])
      .map(([domain, t]) => ({ domain, ...t, weight: DOMAIN_WEIGHTS[domain] ?? 0 })),
    byObjective: [...objectives]
      .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
      .map(([objective, t]) => ({ objective, ...t })),
    missed,
    unanswered,
  };
}

const pct = (t: Tally) => (t.answered === 0 ? "-" : `${Math.round((100 * t.right) / t.answered)}%`);

/** Builds practice-scores.md. It never contains question text. */
export function renderReport(r: Result, date: string): string {
  const total = r.byStep.reduce((a, s) => ({ answered: a.answered + s.answered, right: a.right + s.right }), { answered: 0, right: 0 });
  const out: string[] = [
    "# Practice scores",
    "",
    `Made by my scorer (\`step-22-know-the-exam/scorer\`, \`npm run score\`) on ${date}, from \`work/practice-answers.md\` and the answer keys in the step 1 to 21 READMEs.`,
    "",
    `**Total: ${total.right} of ${total.answered} right (${pct(total)}).** Unanswered: ${r.unanswered}.`,
    "",
    "## By step",
    "",
    "| Step | Answered | Right | Percent |",
    "| --- | --- | --- | --- |",
    ...r.byStep.map((s) => `| ${String(s.step).padStart(2, "0")} | ${s.answered} of ${s.total} | ${s.right} | ${pct(s)} |`),
    "",
    "## By domain",
    "",
    "| Domain | Guide weight | Answered | Right | Percent |",
    "| --- | --- | --- | --- | --- |",
    ...r.byDomain.map((d) => `| ${d.domain}. ${d.name} | ${d.weight}% | ${d.answered} | ${d.right} | ${pct(d)} |`),
    "",
    "## By objective",
    "",
    "| Objective | Answered | Right | Percent |",
    "| --- | --- | --- | --- |",
    ...r.byObjective.map((o) => `| ${o.objective} ${o.name} | ${o.answered} | ${o.right} | ${pct(o)} |`),
    "",
    "## Questions I missed",
    "",
    "Step, question number, objective and the book lesson to read (no question text).",
    "",
    ...r.missed.map((m) => `- Step ${String(m.step).padStart(2, "0")}, question ${m.number}, objective ${m.objective}: [${m.lessonTitle}](${m.lessonUrl})`),
    "",
  ];
  return out.join("\n");
}
