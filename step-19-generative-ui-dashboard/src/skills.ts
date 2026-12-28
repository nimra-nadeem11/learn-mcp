import type { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry, type Skill, type SkillReadResult, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import reviewSkillMd from "../skills/monthly-sales-review/SKILL.md?raw";
import reviewWidgetsMd from "../skills/monthly-sales-review/references/widgets.md?raw";
import reviewIntentsMd from "../skills/monthly-sales-review/references/dashboard-intents.md?raw";
import { PLAYBOOK_SKILL_NAME, getPlaybook, renderPlaybookSkill } from "./playbook";
import type { TenantContext } from "./tenant";

// Skills over MCP (io.modelcontextprotocol/skills). The SDK's SkillsExtension does
// the protocol work: it answers skills/list and skills/get, serves every skill
// file through resources/read under skill://, checks each entry (frontmatter,
// digests, sizes) before it goes out, adds ttlMs and cacheScope, and declares the
// capability. We decide the rest, here: which skills this caller may see, what
// is in them, and how long a client may keep them.
//
// The skill files live in ../skills/<name>/, versioned beside the tools they use,
// and are bundled into the Worker as text (Vite's ?raw), so the Worker reads no
// file system at run time.

/** Every skill URI this server serves starts with this. */
export const SKILL_ROOT = "skill://stockroom/";

/** One skill: its path under SKILL_ROOT and its files, keyed by path inside the skill. */
interface SkillFolder {
  path: string;
  files: Record<string, string>;
}

/** The skills every company gets. They hold no company data. */
const SHARED_SKILLS: SkillFolder[] = [
  {
    path: "monthly-sales-review",
    files: {
      "SKILL.md": reviewSkillMd,
      "references/widgets.md": reviewWidgetsMd,
      // Step 19: which screen answers which sales question (DESIGN.md section 3).
      "references/dashboard-intents.md": reviewIntentsMd,
    },
  },
];

// A skills/list answer can depend on who is asking (step 10's company playbook),
// so it is private: a client or proxy may reuse it only for the same signed-in
// user, never hand it to another company. ttlMs 0: always ask again, so an
// admin's change shows up on the next list. This is a caching hint only; the
// access check is the tenant context, on every request.
const CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

/** A skill folder made ready to serve: its entry (with digests) and its files by full URI. */
interface ServedSkill {
  entry: Skill;
  files: Map<string, string>;
}

async function serve(folder: SkillFolder): Promise<ServedSkill> {
  // skillEntry checks the frontmatter and works out each file's sha256 digest and
  // size, which the client checks every file against before it uses it.
  const entry = await skillEntry(`stockroom/${folder.path}`, folder.files);
  const files = new Map(Object.entries(folder.files).map(([file, text]) => [`${SKILL_ROOT}${folder.path}/${file}`, text]));
  return { entry, files };
}

/**
 * The skills this caller may see: the shared ones, plus their own company's
 * playbook when its admins have written one. `tenant` is the verified caller from
 * src/tenant.ts, so the playbook is read for the company in the token, through
 * row-level security, never for a company the client names. Every company gets
 * the same URI, skill://stockroom/company-playbook/SKILL.md, with its own content:
 * that is why every answer is cacheScope private.
 */
async function skillsFor(tenant: TenantContext): Promise<ServedSkill[]> {
  const playbook = await getPlaybook(tenant);
  const folders = playbook ? [...SHARED_SKILLS, { path: PLAYBOOK_SKILL_NAME, files: { "SKILL.md": renderPlaybookSkill(playbook) } }] : SHARED_SKILLS;
  return Promise.all(folders.map(serve));
}

/** A SkillSource for one request: list, get and read all go through skillsFor. */
function sourceFor(tenant: TenantContext): SkillSource {
  // Built once per request and only when a skills method is called, so a
  // tools/call never pays for it.
  let served: Promise<ServedSkill[]> | undefined;
  const skills = () => (served ??= skillsFor(tenant));

  return {
    async list() {
      return { skills: (await skills()).map((s) => s.entry) };
    },
    async get(uri) {
      return (await skills()).find((s) => s.entry.uri === uri)?.entry;
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      for (const skill of await skills()) {
        const text = skill.files.get(uri);
        if (text !== undefined) return { text, mimeType: "text/markdown" };
      }
      return undefined;
    },
  };
}

/** Serves this caller's skills on `server`. Call it before the server connects. */
export function registerSkills(server: McpServer, tenant: TenantContext): void {
  new SkillsExtension({ source: sourceFor(tenant), baseUri: SKILL_ROOT, cacheHint: CACHE_HINT, strict: true }).attach(server);
}
