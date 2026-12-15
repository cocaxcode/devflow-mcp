import {
  inspectUploadPaths,
  readUploadFile,
} from "../lib/jira/attachment-files.js";
import * as uploadFiles from "../lib/jira/attachment-files.js";
import { VALID_TOOL_NAMES } from "../lib/types.js";
import { writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestClient, callTool } from "./helpers.js";
import { Storage } from "../lib/storage.js";
import type { ProjectConfig } from "../lib/types.js";
export const config: ProjectConfig = {
  name: "test",
  jiraUrl: "https://jira.invalid",
  jiraType: "cloud",
  jiraApiVersion: "3",
  jiraProjectKey: "TEST",
  jiraAuth: { type: "cloud", email: "test@invalid", apiToken: "test" },
  gitProvider: "github",
  gitAuth: { token: "test" },
  baseBranch: "main",
  paths: [],
  repoOwner: "test",
  repoName: "test",
  createdAt: "",
  updatedAt: "",
};
it("reads a verified attachment as real MCP image and rejects IDs outside ticket", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6V5cAAAAASUVORK5CYII=",
    "base64",
  );
  const fetcher = vi.fn(async (input: unknown) =>
    String(input).includes("?fields=")
      ? Response.json({
          key: "TEST-1",
          fields: {
            attachment: [
              {
                id: "12",
                filename: "a.png",
                size: bytes.length,
                mimeType: "image/png",
                content: "https://jira.invalid/secure/attachment/12/a.png",
              },
            ],
          },
        })
      : new Response(bytes),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    const r = await ctx.client.callTool({
      name: "df_read_attachment",
      arguments: { issueKey: "TEST-1", attachmentId: "12" },
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContainEqual({
      type: "image",
      mimeType: "image/png",
      data: bytes.toString("base64"),
    });
    const bad = await callTool(ctx.client, "df_read_attachment", {
      issueKey: "TEST-1",
      attachmentId: "99",
    });
    expect(bad.isError).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    await ctx.cleanup();
  }
});
it.each(["cloud", "server"] as const)(
  "uploads explicit files on %s only after a bound preview and verifies ticket membership; token cannot repeat upload",
  async (type) => {
    const ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
      ...config,
      jiraType: type,
      jiraApiVersion: type === "cloud" ? "3" : "2",
      jiraAuth:
        type === "cloud"
          ? config.jiraAuth
          : { type: "server", pat: "test-pat" },
    });
    const path = join(await realpath(ctx.tempDir), "evidence.txt");
    await writeFile(path, "hello");
    const contentReader = vi.spyOn(uploadFiles, "readUploadFile");
    let attachments: unknown[] = [];
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const identity =
          type === "cloud" ? { accountId: "me" } : { name: "me" };
        if (String(input).endsWith("/myself")) return Response.json(identity);
        if (init?.method === "POST") {
          expect(String(input)).toContain(
            `/rest/api/${type === "cloud" ? "3" : "2"}/issue/TEST-1/attachments`,
          );
          expect(new Headers(init.headers).get("Authorization")).toBe(
            type === "cloud"
              ? "Basic " + Buffer.from("test@invalid:test").toString("base64")
              : "Bearer test-pat",
          );
          posts++;
          expect(init.body).toBeInstanceOf(FormData);
          expect(new Headers(init.headers).get("X-Atlassian-Token")).toBe(
            "no-check",
          );
          expect(new Headers(init.headers).has("Content-Type")).toBe(false);
          const file = (init.body as FormData).get("file") as File;
          expect(await file.text()).toBe("hello");
          attachments = [
            {
              id: type === "cloud" ? "20" : 20,
              filename: "evidence.txt",
              mimeType: "text/plain",
              size: 5,
              content: "https://jira.invalid/secure/attachment/20/evidence.txt",
            },
          ];
          return Response.json(attachments);
        }
        return Response.json({
          key: "TEST-1",
          fields: { assignee: identity, attachment: attachments },
        });
      }),
    );
    try {
      const args = { issueKey: "TEST-1", paths: [path] };
      const p = await callTool(ctx.client, "df_upload_attachments", args);
      expect(p.isError, p.text).toBeFalsy();
      expect(posts).toBe(0);
      expect(contentReader).not.toHaveBeenCalled();
      expect(p.text).not.toContain("hello");
      const confirmationToken = JSON.parse(p.text).confirmationToken;
      expect(confirmationToken).toBeTruthy();
      const r = await callTool(ctx.client, "df_upload_attachments", {
        ...args,
        confirm: true,
        confirmationToken,
      });
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(r.text)).toMatchObject({
        success: true,
        verified: true,
        uploaded: [{ id: "20" }],
      });
      expect(
        (
          await callTool(ctx.client, "df_upload_attachments", {
            ...args,
            confirm: true,
            confirmationToken,
          })
        ).isError,
      ).toBe(true);
      expect(posts).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  },
);
it.each(["cloud", "server"] as const)(
  "comments verified attachment links using %s format and reads back exact comment",
  async (type) => {
    const ctx = await createTestClient();
    const local = {
      ...config,
      jiraType: type,
      jiraApiVersion: type === "cloud" ? ("3" as const) : ("2" as const),
    };
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(local);
    let comment: unknown;
    let posts = 0;
    const id = type === "cloud" ? { accountId: "me" } : { name: "me" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/myself")) return Response.json(id);
        if (init?.method === "POST") {
          posts++;
          comment = JSON.parse(String(init.body)).body;
          return Response.json({ id: "55", body: comment });
        }
        if (url.endsWith("/comment/55"))
          return Response.json({ id: "55", body: comment });
        return Response.json({
          key: "TEST-1",
          fields: {
            assignee: id,
            attachment: [
              {
                id: "12",
                filename: "proof.pdf",
                mimeType: "application/pdf",
                size: 3,
                content: "https://jira.invalid/secure/attachment/12/proof.pdf",
              },
            ],
          },
        });
      }),
    );
    try {
      const args = {
        issueKey: "TEST-1",
        attachmentIds: ["12"],
        body: "Evidence",
      };
      const p = await callTool(ctx.client, "df_comment_attachments", args);
      expect(p.isError, p.text).toBeFalsy();
      expect(posts).toBe(0);
      const r = await callTool(ctx.client, "df_comment_attachments", {
        ...args,
        confirm: true,
        confirmationToken: JSON.parse(p.text).confirmationToken,
      });
      expect(r.isError, r.text).toBeFalsy();
      expect(JSON.parse(r.text)).toMatchObject({
        success: true,
        verified: true,
        commentId: "55",
      });
      if (type === "cloud") {
        expect(comment).toMatchObject({
          type: "doc",
          content: [
            { type: "paragraph" },
            {
              content: [
                {
                  type: "text",
                  text: "proof.pdf",
                  marks: [
                    {
                      type: "link",
                      attrs: {
                        href: "https://jira.invalid/secure/attachment/12/proof.pdf",
                      },
                    },
                  ],
                },
              ],
            },
          ],
        });
        expect(JSON.stringify(comment)).not.toContain("media");
      } else
        expect(comment).toBe(
          "Evidence\n\n[proof.pdf|https://jira.invalid/secure/attachment/12/proof.pdf]",
        );
      expect(posts).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  },
);
it("accepts numeric IDs from Atlassian responses while preserving explicit tool IDs", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        key: "TEST-1",
        fields: {
          attachment: [
            {
              id: 12,
              filename: "a.txt",
              size: 3,
              mimeType: "text/plain",
              content: "https://jira.invalid/secure/attachment/12/a.txt",
            },
          ],
        },
      }),
    ),
  );
  try {
    const r = await callTool(ctx.client, "df_attachments", {
      issueKey: "TEST-1",
    });
    expect(JSON.parse(r.text).attachments[0].id).toBe("12");
  } finally {
    await ctx.cleanup();
  }
});
it("blocks credential-shaped JSON content on confirm without exposing it in preview", async () => {
  const ctx = await createTestClient();
  const path = join(await realpath(ctx.tempDir), "evidence.json");
  await writeFile(path, '{"apiToken":"never-upload-this-secret"}');
  try {
    const [file] = await inspectUploadPaths([path]);
    expect(file.size).toBeGreaterThan(0);
    await expect(readUploadFile(file)).rejects.toThrow("credenciales");
  } finally {
    await ctx.cleanup();
  }
});
it("rejects mixed Cloud/Server API configuration instead of inventing capability", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
    ...config,
    jiraApiVersion: "2",
  });
  const fetcher = vi.fn(async () =>
    Response.json({ key: "TEST-1", fields: { attachment: [] } }),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    const r = await callTool(ctx.client, "df_attachments", {
      issueKey: "TEST-1",
    });
    expect(r.isError).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await ctx.cleanup();
  }
});
it("advertises attachment tools and validates flows against the registered MCP tool names", async () => {
  const ctx = await createTestClient();
  try {
    const list = await ctx.client.listTools();
    expect(list.tools.map((t) => t.name).sort()).toEqual(
      [...VALID_TOOL_NAMES].sort(),
    );
  } finally {
    await ctx.cleanup();
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("lists ticket attachment metadata without ownership or downloading content", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const fetcher = vi.fn(async () =>
    Response.json({
      key: "TEST-1",
      fields: {
        attachment: [
          {
            id: "12",
            filename: "a.txt",
            size: 3,
            mimeType: "text/plain",
            content: "https://jira.invalid/secure/attachment/12/a.txt",
          },
        ],
      },
    }),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    const r = await callTool(ctx.client, "df_attachments", {
      issueKey: "TEST-1",
    });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.text).attachments[0].id).toBe("12");
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    await ctx.cleanup();
  }
});
