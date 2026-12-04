import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestClient, callTool, type TestContext } from "./helpers.js";
import { Storage } from "../lib/storage.js";
import type { ProjectConfig } from "../lib/types.js";

const config: ProjectConfig = {
  name: "test",
  jiraUrl: "https://jira.invalid",
  jiraType: "server",
  jiraApiVersion: "2",
  jiraProjectKey: "TEST",
  jiraAuth: { type: "server", pat: "test" },
  gitProvider: "github",
  gitAuth: { token: "test" },
  baseBranch: "main",
  paths: [],
  repoOwner: "test",
  repoName: "test",
  createdAt: "",
  updatedAt: "",
};
const target = {
  provider: "smart-checklist-dc",
  issueKey: "TEST-1",
  fieldId: "customfield_10001",
};
describe("Smart Checklist DC over MCP", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await ctx.cleanup();
  });
  it.each(
    ["-", "+", "x", "~"].flatMap((marker) =>
      ["TODO", "DONE"].map((state) => ({ marker, state })),
    ),
  )(
    "sets $marker to $state without touching other lines",
    async ({ marker, state }) => {
      const raw = `# Task\r\n> Task\n${marker}\tTask\r\nx Other\n~ Another\nunknown`;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) =>
          String(input).endsWith("/myself")
            ? Response.json({ name: "owner" })
            : Response.json({
                fields: { [target.fieldId]: raw, assignee: { name: "owner" } },
              }),
        ),
      );
      const response = await callTool(ctx.client, "df_update_checklist", {
        ...target,
        change: { op: "setState", text: "Task", state },
      });
      expect(response.isError).toBeFalsy();
      expect(JSON.parse(response.text).after).toBe(
        raw.replace(`${marker}\tTask`, `${state === "DONE" ? "+" : "-"}\tTask`),
      );
    },
  );
  it.each([
    { name: "", displayName: "owner" },
    { displayName: "owner" },
    { name: "different", displayName: "owner" },
  ])("never uses display-name fallback for ownership: %s", async (user) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/myself")
          ? Response.json(user)
          : Response.json({
              fields: {
                [target.fieldId]: "- Task",
                assignee: { name: "owner", displayName: "owner" },
              },
            }),
      ),
    );
    const response = await callTool(ctx.client, "df_update_checklist", {
      ...target,
      change: { op: "replaceRaw", raw: "- New" },
    });
    expect(response.isError).toBe(true);
    expect(response.text).toContain("identidad verificable");
  });
  it("reports a sent but unverifiable PUT distinctly when readback is denied", async () => {
    let sent = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PUT") {
          sent = true;
          return new Response(null, { status: 204 });
        }
        if (sent) return new Response(null, { status: 403 });
        return String(input).endsWith("/myself")
          ? Response.json({ name: "owner" })
          : Response.json({
              fields: {
                [target.fieldId]: "- Task",
                assignee: { name: "owner" },
              },
            });
      }),
    );
    const edit = {
      ...target,
      change: { op: "setState", text: "Task", state: "DONE" },
    };
    const preview = JSON.parse(
      (await callTool(ctx.client, "df_update_checklist", edit)).text,
    );
    const response = await callTool(ctx.client, "df_update_checklist", {
      ...edit,
      confirm: true,
      revision: preview.revision,
      confirmationToken: preview.confirmationToken,
    });
    expect(response.isError).toBe(true);
    expect(response.text).toContain("PUT enviado");
    expect(response.text).toContain("sin verificar");
  });
  it("exposes schemas and allows explicit checklist steps in saved flows", async () => {
    const tools = await ctx.client.listTools();
    const update = tools.tools.find(
      (tool) => tool.name === "df_update_checklist",
    );
    expect(update?.inputSchema.properties).toHaveProperty("fieldId");
    expect(update?.inputSchema.properties).toHaveProperty("provider");
    expect(
      (
        await callTool(ctx.client, "df_flow_create", {
          name: "checklists",
          trigger: "explicit Smart Checklist DC",
          steps: [
            { tool: "df_checklist_fields" },
            { tool: "df_get_checklist" },
            { tool: "df_update_checklist" },
          ],
        })
      ).isError,
    ).toBeFalsy();
  });
  it.each(["missing", "duplicate", "heading", "details", "multiline", "blank"])(
    "blocks unsafe text selection: %s",
    async (mode) => {
      const raw =
        mode === "duplicate"
          ? "- Task\n+ Task"
          : mode === "heading"
            ? "# Task"
            : mode === "details"
              ? "> Task"
              : "- Other";
      const fetchMock = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          if (init?.method !== "GET") throw new Error("unexpected write");
          return String(input).endsWith("/myself")
            ? Response.json({ name: "owner" })
            : Response.json({
                fields: { [target.fieldId]: raw, assignee: { name: "owner" } },
              });
        },
      );
      vi.stubGlobal("fetch", fetchMock);
      expect(
        (
          await callTool(ctx.client, "df_update_checklist", {
            ...target,
            change: {
              op: "setState",
              text:
                mode === "multiline"
                  ? "Task\nOther"
                  : mode === "blank"
                    ? " "
                    : "Task",
              state: "DONE",
            },
          })
        ).isError,
      ).toBe(true);
      expect(
        fetchMock.mock.calls.every(([, init]) => init?.method !== "PUT"),
      ).toBe(true);
    },
  );
  it.each([
    "description",
    "customfield_x",
    "customfield_1,description",
    "customfield_1/",
  ])("rejects invalid field id %s before HTTP", async (fieldId) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      (await callTool(ctx.client, "df_get_checklist", { ...target, fieldId }))
        .isError,
    ).toBe(true);
    expect(
      (
        await callTool(ctx.client, "df_update_checklist", {
          ...target,
          fieldId,
          change: { op: "replaceRaw", raw: "- New" },
        })
      ).isError,
    ).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([null, 123, {}, [], undefined])(
    "rejects non-string/missing values %s",
    async (raw) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ fields: { [target.fieldId]: raw } })),
      );
      expect(
        (await callTool(ctx.client, "df_get_checklist", target)).isError,
      ).toBe(true);
    },
  );
  it.each([
    "revision",
    "owner",
    "identity",
    "token",
    "field",
    "issue",
    "change",
    "instance",
  ])("blocks changed confirmation context: %s", async (mode) => {
    let raw = "- Task";
    let owner: string | undefined = "owner";
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== "GET") throw new Error("unexpected write");
        return String(input).endsWith("/myself")
          ? Response.json({ name: "owner" })
          : Response.json({
              fields: {
                [target.fieldId]: raw,
                customfield_999: raw,
                assignee: { name: owner },
              },
            });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const edit = {
      ...target,
      change: { op: "setState", text: "Task", state: "DONE" },
    };
    const preview = JSON.parse(
      (await callTool(ctx.client, "df_update_checklist", edit)).text,
    );
    if (mode === "revision") raw += "\n- Added";
    if (mode === "owner") owner = "other";
    if (mode === "identity") owner = undefined;
    if (mode === "instance")
      vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
        ...config,
        jiraUrl: "https://other.invalid",
      });
    const confirmed = {
      ...edit,
      confirm: true,
      revision: preview.revision,
      confirmationToken: mode === "token" ? "wrong" : preview.confirmationToken,
      ...(mode === "field" ? { fieldId: "customfield_999" } : {}),
      ...(mode === "issue" ? { issueKey: "TEST-2" } : {}),
      ...(mode === "change"
        ? { change: { op: "setState", text: "Task", state: "TODO" } }
        : {}),
    };
    expect(
      (await callTool(ctx.client, "df_update_checklist", confirmed)).isError,
    ).toBe(true);
    expect(
      fetchMock.mock.calls.every(([, init]) => init?.method !== "PUT"),
    ).toBe(true);
  });
  it.each([401, 403, 409, 400])(
    "reports PUT HTTP %s, never claims success",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          if (init?.method === "PUT") return new Response("denied", { status });
          return String(input).endsWith("/myself")
            ? Response.json({ name: "owner" })
            : Response.json({
                fields: {
                  [target.fieldId]: "- Task",
                  assignee: { name: "owner" },
                },
              });
        }),
      );
      const edit = {
        ...target,
        change: { op: "setState", text: "Task", state: "DONE" },
      };
      const preview = JSON.parse(
        (await callTool(ctx.client, "df_update_checklist", edit)).text,
      );
      expect(
        (
          await callTool(ctx.client, "df_update_checklist", {
            ...edit,
            confirm: true,
            revision: preview.revision,
            confirmationToken: preview.confirmationToken,
          })
        ).isError,
      ).toBe(true);
    },
  );
  it("detects an ignored PUT by reading back the exact field", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PUT") return new Response(null, { status: 204 });
        return String(input).endsWith("/myself")
          ? Response.json({ name: "owner" })
          : Response.json({
              fields: {
                [target.fieldId]: "- Task",
                assignee: { name: "owner" },
              },
            });
      }),
    );
    const edit = {
      ...target,
      change: { op: "setState", text: "Task", state: "DONE" },
    };
    const preview = JSON.parse(
      (await callTool(ctx.client, "df_update_checklist", edit)).text,
    );
    const response = await callTool(ctx.client, "df_update_checklist", {
      ...edit,
      confirm: true,
      revision: preview.revision,
      confirmationToken: preview.confirmationToken,
    });
    expect(response.isError).toBe(true);
    expect(response.text).toContain("verificacion posterior");
  });
  it("requires explicit provider and refuses Cloud without making requests", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      (
        await callTool(ctx.client, "df_get_checklist", {
          issueKey: target.issueKey,
          fieldId: target.fieldId,
        })
      ).isError,
    ).toBe(true);
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
      ...config,
      jiraType: "cloud",
      jiraApiVersion: "3",
    });
    for (const [tool, params] of [
      ["df_checklist_fields", { provider: target.provider }],
      ["df_get_checklist", target],
      [
        "df_update_checklist",
        { ...target, change: { op: "replaceRaw", raw: "- New" } },
      ],
    ] as const)
      expect((await callTool(ctx.client, tool, params)).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("creates items by replacing raw only after confirmed preview", async () => {
    let raw = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/myself"))
          return Response.json({ name: "owner" });
        if (init?.method === "PUT") {
          raw = JSON.parse(String(init.body)).fields[target.fieldId];
          return new Response(null, { status: 204 });
        }
        return Response.json({
          fields: { [target.fieldId]: raw, assignee: { name: "owner" } },
        });
      }),
    );
    const edit = {
      ...target,
      change: {
        op: "replaceRaw",
        raw: "- New\n+ Ready\nx Skipped\n~ Working\n# Header\n> details",
      },
    };
    const response = await callTool(ctx.client, "df_update_checklist", edit);
    expect(response.isError).toBeFalsy();
    const proposal = JSON.parse(response.text);
    expect(raw).toBe("");
    expect(
      (
        await callTool(ctx.client, "df_update_checklist", {
          ...edit,
          confirm: true,
          revision: proposal.revision,
          confirmationToken: proposal.confirmationToken,
        })
      ).isError,
    ).toBeFalsy();
    expect(raw).toBe(edit.change.raw);
  });
  it("previews then confirms a unique item toggle, preserves CRLF and verifies after PUT", async () => {
    let raw =
      "# Header\r\n- Task\r\n> details\r\nx Skipped\r\n~ Working\r\n+ Done\r\n";
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/myself"))
          return Response.json({ name: "owner" });
        if (init?.method === "PUT") {
          expect(JSON.parse(String(init.body))).toEqual({
            fields: { [target.fieldId]: raw.replace("- Task", "+ Task") },
          });
          raw = raw.replace("- Task", "+ Task");
          return new Response(null, { status: 204 });
        }
        return Response.json({
          fields: { [target.fieldId]: raw, assignee: { name: "owner" } },
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const edit = {
      ...target,
      change: { op: "setState", text: "Task", state: "DONE" },
    };
    const preview = await callTool(ctx.client, "df_update_checklist", edit);
    expect(preview.isError).toBeFalsy();
    const proposal = JSON.parse(preview.text);
    expect(proposal.after).toBe(raw.replace("- Task", "+ Task"));
    expect(
      fetchMock.mock.calls.every(([, init]) => init?.method !== "PUT"),
    ).toBe(true);
    const saved = await callTool(ctx.client, "df_update_checklist", {
      ...edit,
      confirm: true,
      revision: proposal.revision,
      confirmationToken: proposal.confirmationToken,
    });
    expect(saved.isError).toBeFalsy();
    expect(JSON.parse(saved.text)).toMatchObject({
      success: true,
      verified: true,
      raw,
    });
    const writeIndex = fetchMock.mock.calls.findIndex(
      ([, init]) => init?.method === "PUT",
    );
    expect(fetchMock.mock.calls[writeIndex + 1]?.[1]?.method).toBe("GET");
  });
  it("reads the exact selected custom field with no mutation", async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        Response.json({
          fields: { [target.fieldId]: "- Task\r\n# Header\r\n> details" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await callTool(ctx.client, "df_get_checklist", target);
    expect(response.isError).toBeFalsy();
    expect(JSON.parse(response.text)).toMatchObject({
      raw: "- Task\r\n# Header\r\n> details",
      provider: target.provider,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://jira.invalid/rest/api/2/issue/TEST-1?fields=customfield_10001",
    );
    expect(
      fetchMock.mock.calls.every(([, init]) => init?.method === "GET"),
    ).toBe(true);
  });
  it("discovers all custom string candidates without claiming plugin detection", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      Response.json([
        {
          id: "customfield_10001",
          name: "Renamed",
          custom: true,
          schema: { type: "string", custom: "some:type" },
        },
        {
          id: "customfield_10002",
          name: "Checklists",
          custom: true,
          schema: { type: "number" },
        },
        { id: "description", name: "Checklists", schema: { type: "string" } },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await callTool(ctx.client, "df_checklist_fields", {
      provider: target.provider,
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.text)).toMatchObject({
      provider: target.provider,
      pluginDetected: false,
      candidates: [{ id: target.fieldId, name: "Renamed" }],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://jira.invalid/rest/api/2/field",
    );
  });
});
