import { describe, expect, it } from "vitest";
import { parseAnswerFile, parseAnswerKeys, scoreAll } from "../src/scorer.js";

// A tiny README with only the parts the scorer reads: the "### Answers" section.
const fixtureReadme = `
## Practice questions

**1.** Question text the scorer must never copy.

### Answers

<details>

**1. B.** Why B. *Domain 8, Tools and MCP (8.1 Tool Design and Response Shaping). Read:* [17.2 Tool design](https://example.org/17-2/)

**2. D.** Why D. *Domain 7, Security and Safety (7.2 Deterministic Guardrails and Least Privilege). Read:* [18.1 Auth](https://example.org/18-1/)

**3. A.** Why A. *Domain 8, Tools and MCP (8.2 Tool Errors). Read:* [17.3 Errors](https://example.org/17-3/)

</details>

## Submission checklist
`;

describe("parseAnswerKeys", () => {
  it("reads the letter, domain, objective and book link of each answer", () => {
    const keys = parseAnswerKeys(fixtureReadme, 5);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toEqual({
      step: 5,
      number: 1,
      letter: "B",
      domain: 8,
      domainName: "Tools and MCP",
      objective: "8.1",
      objectiveName: "Tool Design and Response Shaping",
      lessonTitle: "17.2 Tool design",
      lessonUrl: "https://example.org/17-2/",
    });
  });
});

describe("parseAnswerFile", () => {
  it("reads one line per step and leaves a missing number unanswered", () => {
    const answers = parseAnswerFile("# My answers\n\n05: 1 B, 2 A\n06: \n");
    expect(answers.get(5)).toEqual(new Map([[1, "B"], [2, "A"]]));
    expect(answers.has(6)).toBe(false);
  });

  it("rejects a letter outside A to D and names the line", () => {
    expect(() => parseAnswerFile("05: 1 B, 2 E")).toThrow(/line 1.*2 E/);
  });

  it("rejects a question number outside 1 to 15 and names the line", () => {
    expect(() => parseAnswerFile("x\n05: 17 B")).toThrow(/line 2.*17 B/);
  });

  it("rejects a step outside 1 to 21", () => {
    expect(() => parseAnswerFile("22: 1 B")).toThrow(/line 1/);
  });
});

describe("scoreAll", () => {
  it("counts a right answer, a wrong one and an unanswered one", () => {
    const keys = parseAnswerKeys(fixtureReadme, 5);
    // 1 is right, 2 is wrong, 3 is unanswered.
    const answers = parseAnswerFile("05: 1 B, 2 C");
    const result = scoreAll(keys, answers);

    expect(result.byStep).toEqual([{ step: 5, answered: 2, right: 1, total: 3 }]);

    const tools = result.byDomain.find((d) => d.domain === 8);
    expect(tools).toMatchObject({ answered: 1, right: 1, weight: 10 });
    const security = result.byDomain.find((d) => d.domain === 7);
    expect(security).toMatchObject({ answered: 1, right: 0, weight: 8 });

    expect(result.missed).toEqual([
      { step: 5, number: 2, objective: "7.2", lessonTitle: "18.1 Auth", lessonUrl: "https://example.org/18-1/" },
    ]);
    expect(result.unanswered).toBe(1);
  });
});
