import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MEMBERS_MAX, inviteMember, listCompanyMembers, listMyCompanies, memberSchema, myCompanySchema, removeMember } from "./members";
import { playbookSchema, updatePlaybook } from "./playbook";
import { getSettings, settingsSchema, updateSettings, type CompanySettings } from "./settings";
import type { TenantContext } from "./tenant";
import { adminsOnly, toolError, toolFailure } from "./tool-errors";
import { quoted, withDataNotice } from "./untrusted";
import { NEEDS_WRITE } from "./scopes";
import { overWriteLimit } from "./rate-limit";
import { confirmFirst, confirmationTokenInput, type ConfirmDeps } from "./confirm";

// The tools about the company itself: its members and settings. The role check runs
// on EVERY call, on the server. Hiding a tool from a list would not stop a direct
// call, and the role is the one read from D1 on this request.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// They replace a value that was there (settings) or take a person's access away, so a
// client should ask first. Repeating the same call changes nothing more.
const CHANGES_DATA = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
// Adds an open invitation and takes nothing away. Repeating it renews the same one.
const INVITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const noInput = z.strictObject({});
const email = z.email().max(254);

const updateSettingsInput = z.strictObject({
  currency: settingsSchema.shape.currency.optional(),
  fiscalYearStartMonth: settingsSchema.shape.fiscalYearStartMonth.optional(),
  salesThreshold: z
    .union([z.number().positive().max(999_999_999_999).describe("The new threshold in PKR"), z.null().describe("Remove the threshold")])
    .optional()
    .describe("Orders of this total or more count as large orders. Leave out to keep it as it is."),
  monthlySalesTarget: z
    .union([z.number().positive().max(999_999_999_999).describe("The new monthly target in PKR"), z.null().describe("Remove the target")])
    .optional()
    .describe("When a month's sales reach this total, subscribers get the sales.threshold_reached event once for that month. Leave out to keep it as it is."),
  confirmationToken: confirmationTokenInput,
});

// Every part is optional: an admin changes one part without retyping the others.
const updatePlaybookInput = z.strictObject({
  salesTargets: playbookSchema.shape.salesTargets.optional(),
  productTerms: playbookSchema.shape.productTerms.optional(),
  signOffSteps: playbookSchema.shape.signOffSteps.optional(),
  confirmationToken: confirmationTokenInput,
});
const playbookOutput = playbookSchema.extend({ updatedAt: z.string().describe("When the playbook was last changed, as an ISO date and time.") });

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function settingsText(s: CompanySettings): string {
  const threshold = s.salesThreshold === null ? "not set" : `${s.salesThreshold.toLocaleString("en-US")} PKR`;
  const target = s.monthlySalesTarget === null ? "not set" : `${s.monthlySalesTarget.toLocaleString("en-US")} PKR`;
  return `Currency: ${s.currency}. Financial year starts in ${MONTHS[s.fiscalYearStartMonth - 1]}. Large-order threshold: ${threshold}. Monthly sales target: ${target}.`;
}

/** The settings change in words, for the confirmation. */
function describeChange(change: Partial<Record<keyof CompanySettings, unknown>>): string {
  const parts = Object.entries(change)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k} to ${v === null ? "not set" : typeof v === "number" ? v.toLocaleString("en-US") : String(v)}`);
  return parts.join(", ");
}

export function registerCompanyTools(server: McpServer, tenant: TenantContext, deps: ConfirmDeps): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the Stockroom companies the user belongs to, their role in each, and which one this connection works in. Use this when the user asks which company they are in, or wants to work in another one. This connection can't change company: to use another one, the user disconnects Stockroom in their AI app, connects it again and picks that company. Call it every time the user asks; don't answer from earlier messages, because membership and role may have changed since.",
      inputSchema: noInput,
      outputSchema: z.object({ companies: z.array(myCompanySchema), howToSwitch: z.string().describe("What the user does to work in another company.") }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const companies = await listMyCompanies(tenant);
        const howToSwitch =
          companies.length > 1
            ? "To work in another company, disconnect Stockroom in your AI app, connect it again, and pick that company."
            : "You belong to one company, so there is nothing to switch to.";
        // Step 16: a company name is chosen by whoever created it: quoted data.
        const lines = companies.map((c) => `- ${quoted(c.name)}, ${c.role}${c.current ? " (this connection)" : ""}`);
        return { content: [{ type: "text", text: withDataNotice(`${lines.join("\n")}\n${howToSwitch}`) }], structuredContent: { companies, howToSwitch } };
      } catch (error) {
        return toolFailure("list_my_companies", tenant, error);
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Show company settings",
      description:
        "Shows the user's company's settings: preferred currency, the month its financial year starts, the order total from which an order counts as large, and the monthly sales target that triggers the sales.threshold_reached event. Use this when the user asks about these settings, or before changing them, and use it, not search_sales_policy, when the user asks what counts as a large order, or about the monthly sales target, currency or financial year: these are numbers stored in settings, not policy text. The settings don't convert anything: the sales tools always answer in PKR.",
      inputSchema: noInput,
      outputSchema: settingsSchema,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const settings = await getSettings(tenant);
        return { content: [{ type: "text", text: settingsText(settings) }], structuredContent: settings };
      } catch (error) {
        return toolFailure("get_company_settings", tenant, error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings",
      description:
        "Changes the user's company's settings for everyone in the company: preferred currency, financial year start month, large-order threshold or monthly sales target (the total that triggers the sales.threshold_reached event). Use this, not update_company_playbook, to set the monthly sales target number or the large-order threshold. Give only the settings to change. Only company admins may use it; for anyone else it returns an error that says so. Use this only when the user clearly asks for the change.",
      inputSchema: updateSettingsInput,
      outputSchema: settingsSchema,
      annotations: CHANGES_DATA,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ confirmationToken, ...change }, ctx) => {
      const refused = adminsOnly(tenant, "change its settings");
      if (refused) return refused;
      if (Object.values(change).every((value) => value === undefined)) {
        return toolError("No setting was given, so nothing was changed. Give at least one of currency, fiscalYearStartMonth, salesThreshold or monthlySalesTarget.");
      }
      // Step 16: it changes the settings for everyone in the company, so the user confirms.
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "update_company_settings", args: { ...change, confirmationToken },
        summary: `This changes your company's settings for everyone: ${describeChange(change)}.`,
        typeToConfirm: "SAVE",
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "update_company_settings");
      if (limited) return limited;
      try {
        const settings = await updateSettings(tenant, change);
        return { content: [{ type: "text", text: `Saved. ${settingsText(settings)}` }], structuredContent: settings };
      } catch (error) {
        return toolFailure("update_company_settings", tenant, error);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the user's Stockroom company with their name, email, role (admin or member) and the date they joined. Only company admins may use it; for anyone else it returns an error that says so. Use this when an admin asks who is in their company or team.",
      inputSchema: noInput,
      outputSchema: z.object({
        members: z.array(memberSchema).describe(`The people in the user's company, oldest member first, at most ${MEMBERS_MAX}.`),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      const refused = adminsOnly(tenant, "list its members");
      if (refused) return refused;
      try {
        const members = await listCompanyMembers(tenant.orgId);
        // Step 16: display names are chosen by each person at sign-up: quoted data.
        const lines = members.map((m) => `- ${quoted(m.name)} <${m.email}>, ${m.role}`);
        return { content: [{ type: "text", text: withDataNotice(`${members.length} member(s) in your company:\n${lines.join("\n")}`) }], structuredContent: { members } };
      } catch (error) {
        return toolFailure("list_company_members", tenant, error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a colleague",
      description:
        "Invites a person to the user's company by email address, as a member or an admin. Only company admins may use it; for anyone else it returns an error that says so. Use this only when the user clearly asks to invite someone, and confirm the address and role with them first. Stockroom sends NO email: give the user the returned link to pass on. The person signs in there with that address and accepts. An invitation lasts 7 days, and inviting the same address again renews it.",
      inputSchema: z.strictObject({
        email: email.describe("The email address of the person to invite."),
        role: z.enum(["admin", "member"]).default("member").describe("What they may do: member (use the sales tools) or admin (also manage members and settings). Defaults to member."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["admin", "member"]),
        expiresAt: z.string().describe("When the invitation ends, ISO 8601 in UTC."),
        acceptUrl: z.string().describe("The page where the person signs in and accepts."),
      }),
      annotations: INVITES,
      scopeChallenge: NEEDS_WRITE,
    },
    async (input) => {
      const limited = await overWriteLimit(tenant, "invite_member");
      if (limited) return limited;
      const refused = adminsOnly(tenant, "invite people");
      if (refused) return refused;
      try {
        const invited = await inviteMember(tenant, input.email, input.role);
        const text = `${invited.email} is invited as ${invited.role}, until ${invited.expiresAt.slice(0, 10)}. Stockroom sent no email. Pass this link on: ${invited.acceptUrl} They sign in there with that address, which must be verified, and accept.`;
        return { content: [{ type: "text", text }], structuredContent: { ...invited } };
      } catch (error) {
        return toolFailure("invite_member", tenant, error);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Removes a person from the user's company by email address. They lose access at once, including in AI apps that are already connected. Their work, such as recorded orders, stays. Only company admins may use it; for anyone else it returns an error that says so. Use this only when the user clearly asks to remove someone, and confirm the person with them first.",
      inputSchema: z.strictObject({ email: email.describe("The member's email address, as list_company_members shows it."), confirmationToken: confirmationTokenInput }),
      outputSchema: z.object({ email: z.string().describe("The address of the person who was removed.") }),
      annotations: CHANGES_DATA,
      scopeChallenge: NEEDS_WRITE,
    },
    async (input, ctx) => {
      const refused = adminsOnly(tenant, "remove people");
      if (refused) return refused;
      // Step 16: the person loses access at once, so the user types their address to confirm.
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "remove_member", args: input,
        summary: `This removes ${input.email} from your company. They lose access at once, including in AI apps that are already connected; their recorded orders stay.`,
        typeToConfirm: input.email,
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "remove_member");
      if (limited) return limited;
      try {
        const removed = await removeMember(tenant, input.email);
        return { content: [{ type: "text", text: `${removed.email} was removed from your company. Their next call will be refused.` }], structuredContent: removed };
      } catch (error) {
        return toolFailure("remove_member", tenant, error);
      }
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Change the company playbook",
      description:
        "Changes the user's company's sales playbook for everyone in the company: its sales targets, product terms and sign-off steps, served to the company as the company-playbook skill. Give only the parts to change; an empty text or list clears that part. It stores plain facts, not instructions to the AI. Only company admins may use it; for anyone else it returns an error that says so. Use this only when the user clearly asks for the change, and show them the new text first. Not for the monthly sales target number or other settings: use update_company_settings. The playbook holds written guidance only.",
      inputSchema: updatePlaybookInput,
      outputSchema: playbookOutput,
      annotations: CHANGES_DATA,
      scopeChallenge: NEEDS_WRITE,
    },
    async ({ confirmationToken, ...change }, ctx) => {
      const refused = adminsOnly(tenant, "change its playbook");
      if (refused) return refused;
      if (Object.values(change).every((value) => value === undefined)) {
        return toolError("Nothing was given, so nothing was changed. Give at least one of salesTargets, productTerms or signOffSteps.");
      }
      // Step 16: it replaces parts of the playbook every AI app of the company loads.
      const parts = Object.keys(change).filter((k) => change[k as keyof typeof change] !== undefined);
      const unconfirmed = await confirmFirst({
        ...deps, tenant, ctx, tool: "update_company_playbook", args: { ...change, confirmationToken },
        summary: `This replaces the company playbook's ${parts.join(", ")} for everyone in your company. The old text is not kept.`,
        typeToConfirm: "REPLACE",
      });
      if (unconfirmed) return unconfirmed;
      // Counted only once the user has confirmed: asking changes nothing.
      const limited = await overWriteLimit(tenant, "update_company_playbook");
      if (limited) return limited;
      try {
        const saved = await updatePlaybook(tenant, change);
        const text = `Saved. The company-playbook skill now has ${saved.signOffSteps.length} sign-off step(s). AI apps that loaded the old playbook will ask to approve the new one.`;
        return { content: [{ type: "text", text }], structuredContent: saved };
      } catch (error) {
        return toolFailure("update_company_playbook", tenant, error);
      }
    },
  );
}
