import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Storage } from "../lib/storage.js";
import { JiraClient } from "../lib/jira/client.js";
import { createHash } from "node:crypto";

const revisionOf = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const targetSchema = {
  provider: z.literal("smart-checklist-dc"),
  issueKey: z.string().regex(/^[A-Z][A-Z0-9_]+-\d+$/),
  fieldId: z.string().regex(/^customfield_\d+$/),
};

const provider = z.literal("smart-checklist-dc");
const result = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const failure = (err: unknown) => ({
  isError: true,
  content: [
    {
      type: "text" as const,
      text: `Error: ${err instanceof Error ? err.message : String(err)}`,
    },
  ],
});
export function registerChecklistTools(
  server: McpServer,
  storage: Storage,
): void {
  server.tool(
    "df_get_checklist",
    "Lee el custom field Smart Checklist DC explicitamente seleccionado; nunca description.",
    targetSchema,
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd());
        if (config.jiraType !== "server" || config.jiraApiVersion !== "2")
          throw new Error(
            "smart-checklist-dc requiere Jira Server/Data Center API 2",
          );
        const raw = await new JiraClient(config).getChecklistRaw(
          params.issueKey,
          params.fieldId,
        );
        return result({ ...params, raw, revision: revisionOf(raw) });
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.tool(
    "df_update_checklist",
    "Smart Checklist DC: preview y confirmacion ligada a revision; cambia un item unico sin alterar otras lineas. Solo issues propios.",
    {
      ...targetSchema,
      change: z.discriminatedUnion("op", [
        z.strictObject({
          op: z.literal("setState"),
          text: z
            .string()
            .min(1)
            .refine((t) => !!t.trim() && !/[\r\n]/.test(t)),
          state: z.enum(["TODO", "DONE"]),
        }),
        z.strictObject({ op: z.literal("replaceRaw"), raw: z.string() }),
      ]),
      revision: z.string().optional(),
      confirmationToken: z.string().optional(),
      confirm: z.boolean().optional(),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd());
        if (config.jiraType !== "server" || config.jiraApiVersion !== "2")
          throw new Error(
            "smart-checklist-dc requiere Jira Server/Data Center API 2",
          );
        const client = new JiraClient(config);
        const before = await client.getAssignedChecklistRaw(
          params.issueKey,
          params.fieldId,
        );
        const revision = revisionOf(before);
        if (params.confirm && params.revision !== revision)
          throw new Error("Conflicto de revision: vuelve a previsualizar");
        const change = params.change;
        let matches = 0;
        const after =
          change.op === "replaceRaw"
            ? change.raw
            : before
                .split(/(\r\n|\n|\r)/)
                .map((line) => {
                  const match = /^([-+x~])([ \t]+)(.*)$/.exec(line);
                  if (!match || match[3] !== change.text) return line;
                  matches++;
                  return (change.state === "DONE" ? "+" : "-") + line.slice(1);
                })
                .join("");
        if (change.op === "setState" && matches !== 1)
          throw new Error(
            "El texto debe coincidir exactamente una vez con un item (no headings/details)",
          );
        const confirmationToken = revisionOf({
          instance: config.jiraUrl,
          provider: params.provider,
          issueKey: params.issueKey,
          fieldId: params.fieldId,
          revision,
          change: params.change,
          after,
        });
        if (!params.confirm)
          return result({
            preview: true,
            ...params,
            revision,
            confirmationToken,
            before,
            after,
          });
        if (params.confirmationToken !== confirmationToken)
          throw new Error("Confirmacion no corresponde al preview");
        await client.updateChecklistRaw(params.issueKey, params.fieldId, after);
        let raw: string;
        try {
          raw = await client.getChecklistRaw(params.issueKey, params.fieldId);
        } catch (err) {
          throw new Error(
            `PUT enviado; resultado sin verificar. Vuelve a leer antes de reintentar: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (raw !== after)
          throw new Error(
            "PUT enviado pero verificacion posterior difiere: posible conflicto; vuelve a leer antes de reintentar",
          );
        return result({
          success: true,
          verified: true,
          provider: params.provider,
          issueKey: params.issueKey,
          fieldId: params.fieldId,
          raw,
          revision: revisionOf(raw),
        });
      } catch (err) {
        return failure(err);
      }
    },
  );
  server.tool(
    "df_checklist_fields",
    "Lista candidatos custom string, no detecta ni identifica el plugin instalado.",
    { provider },
    async () => {
      try {
        const config = await storage.resolveProject(process.cwd());
        if (config.jiraType !== "server" || config.jiraApiVersion !== "2")
          throw new Error(
            "smart-checklist-dc requiere Jira Server/Data Center API 2",
          );
        const fields = await new JiraClient(config).getChecklistFields();
        return result({
          provider: "smart-checklist-dc",
          pluginDetected: false,
          candidates: fields.filter(
            (f) =>
              /^customfield_\d+$/.test(f.id) && f.schema?.type === "string",
          ),
          warning:
            "Candidatos por schema, no por nombre. Confirma el campo con el administrador de Smart Checklist.",
        });
      } catch (err) {
        return failure(err);
      }
    },
  );
}
