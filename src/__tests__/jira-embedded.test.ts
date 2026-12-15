import { afterEach, expect, it, vi } from "vitest";
import { createTestClient, callTool } from "./helpers.js";
import { Storage } from "../lib/storage.js";
import type { ProjectConfig } from "../lib/types.js";
const config: ProjectConfig = {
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
const uuid = "4478e39c-cf9b-41d1-ba92-68589487cd75";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it.each(["cloud", "server"] as const)(
  "embedded %s uses real media/file reference and exact readback",
  async (type) => {
    const ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
      ...config,
      jiraType: type,
      jiraApiVersion: type === "cloud" ? "3" : "2",
    });
    let body: unknown;
    let posts = 0;
    const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/myself"))
        return Response.json(
          type === "cloud" ? { accountId: "me" } : { name: "me" },
        );
      if (url.includes("/attachment/content/12?redirect=true"))
        return new Response(null, {
          status: 303,
          headers: {
            location: `https://api.media.atlassian.com/file/${uuid}/binary?token=SECRET`,
          },
        });
      if (init?.method === "POST") {
        posts++;
        body = JSON.parse(String(init.body)).body;
        return Response.json({ id: "55" });
      }
      if (url.endsWith("/comment/55")) return Response.json({ id: "55", body });
      return Response.json({
        key: "TEST-1",
        fields: {
          assignee: type === "cloud" ? { accountId: "me" } : { name: "me" },
          attachment: [
            {
              id: "12",
              filename: "proof.txt",
              size: 3,
              mimeType: "text/plain",
              content: "https://jira.invalid/secure/attachment/12/proof.txt",
            },
          ],
        },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const args = {
        issueKey: "TEST-1",
        attachmentIds: ["12"],
        presentation: "embedded",
      };
      const p = await callTool(ctx.client, "df_comment_attachments", args);
      expect(p.isError, p.text).toBeFalsy();
      expect(posts).toBe(0);
      expect(p.text).not.toContain("SECRET");
      if (type === "cloud")
        expect(JSON.parse(p.text).body.content[0]).toMatchObject({
          type: "mediaGroup",
          content: [
            {
              type: "media",
              attrs: { id: uuid, type: "file", collection: "" },
            },
          ],
        });
      else expect(JSON.parse(p.text).body).toBe("[^proof.txt]");
      const changed = await callTool(ctx.client, "df_comment_attachments", {
        ...args,
        presentation: "links",
        confirm: true,
        confirmationToken: JSON.parse(p.text).confirmationToken,
      });
      expect(changed.isError).toBe(true);
      expect(posts).toBe(0);
      const r = await callTool(ctx.client, "df_comment_attachments", {
        ...args,
        confirm: true,
        confirmationToken: JSON.parse(p.text).confirmationToken,
      });
      expect(r.isError, r.text).toBeFalsy();
      expect(posts).toBe(1);
      expect(
        fetcher.mock.calls.some(([u]) => String(u).endsWith("/comment/55")),
      ).toBe(true);
      const repeated = await callTool(ctx.client, "df_comment_attachments", {
        ...args,
        confirm: true,
        confirmationToken: JSON.parse(p.text).confirmationToken,
      });
      expect(repeated.isError).toBe(true);
      expect(posts).toBe(1);
      expect(
        fetcher.mock.calls.every(
          ([u]) => !String(u).startsWith("https://api.media"),
        ),
      ).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  },
);
it("embedded PNG uses mediaSingle with actual dimensions, never numeric media ID", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const bytes = Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000280000001e0",
    "hex",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/myself")) return Response.json({ accountId: "me" });
      if (url.includes("?redirect=true"))
        return new Response(null, {
          status: 303,
          headers: {
            location: `https://api.media.atlassian.com/file/${uuid}/binary`,
          },
        });
      if (url.includes("/secure/attachment/")) return new Response(bytes);
      return Response.json({
        key: "TEST-1",
        fields: {
          assignee: { accountId: "me" },
          attachment: [
            {
              id: "12",
              filename: "proof.png",
              size: bytes.length,
              mimeType: "image/png",
              content: "https://jira.invalid/secure/attachment/12/proof.png",
            },
          ],
        },
      });
    }),
  );
  try {
    const p = await callTool(ctx.client, "df_comment_attachments", {
      issueKey: "TEST-1",
      attachmentIds: ["12"],
      presentation: "embedded",
    });
    expect(p.isError, p.text).toBeFalsy();
    expect(JSON.parse(p.text).body.content[0]).toMatchObject({
      type: "mediaSingle",
      attrs: { layout: "center" },
      content: [
        { type: "media", attrs: { id: uuid, width: 640, height: 480 } },
      ],
    });
  } finally {
    await ctx.cleanup();
  }
});
it("rejects unsupported image format instead of silently substituting a card/link", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const fetcher = vi.fn(async (input: unknown) =>
    String(input).endsWith("/myself")
      ? Response.json({ accountId: "me" })
      : Response.json({
          key: "TEST-1",
          fields: {
            assignee: { accountId: "me" },
            attachment: [
              {
                id: "12",
                filename: "proof.svg",
                size: 3,
                mimeType: "image/svg+xml",
                content: "https://jira.invalid/secure/attachment/12/proof.svg",
              },
            ],
          },
        }),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    const p = await callTool(ctx.client, "df_comment_attachments", {
      issueKey: "TEST-1",
      attachmentIds: ["12"],
      presentation: "embedded",
    });
    expect(p.isError).toBe(true);
    expect(p.text).toContain("Formato embedded no soportado");
  } finally {
    await ctx.cleanup();
  }
});
it.each([
  "https://api.media.atlassian.com/file/12/binary?token=SECRET",
  "https://api.media.atlassian.com.evil.invalid/file/4478e39c-cf9b-41d1-ba92-68589487cd75/binary?token=SECRET",
  "http://api.media.atlassian.com/file/4478e39c-cf9b-41d1-ba92-68589487cd75/binary?token=SECRET",
  "https://user:pass@api.media.atlassian.com/file/4478e39c-cf9b-41d1-ba92-68589487cd75/binary?token=SECRET",
  "https://127.0.0.1/file/4478e39c-cf9b-41d1-ba92-68589487cd75/binary?token=SECRET",
])(
  "rejects hostile or non-UUID media redirect without forwarding credentials: %s",
  async (location) => {
    const ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
    const fetcher = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/myself")) return Response.json({ accountId: "me" });
      if (url.includes("?redirect=true"))
        return new Response(null, { status: 303, headers: { location } });
      return Response.json({
        key: "TEST-1",
        fields: {
          assignee: { accountId: "me" },
          attachment: [
            {
              id: "12",
              filename: "proof.txt",
              size: 3,
              mimeType: "text/plain",
              content: "https://jira.invalid/secure/attachment/12/proof.txt",
            },
          ],
        },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const p = await callTool(ctx.client, "df_comment_attachments", {
        issueKey: "TEST-1",
        attachmentIds: ["12"],
        presentation: "embedded",
      });
      expect(p.isError).toBe(true);
      expect(p.text).not.toContain("SECRET");
      expect(
        fetcher.mock.calls.every(([u]) =>
          String(u).startsWith("https://jira.invalid/"),
        ),
      ).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  },
);
it("rejects protocol-relative wiki image filename instead of embedding a remote image", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
    ...config,
    jiraType: "server",
    jiraApiVersion: "2",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) =>
      String(input).endsWith("/myself")
        ? Response.json({ name: "me" })
        : Response.json({
            key: "TEST-1",
            fields: {
              assignee: { name: "me" },
              attachment: [
                {
                  id: "12",
                  filename: "//evil.invalid/a.png",
                  size: 3,
                  mimeType: "image/png",
                  content: "https://jira.invalid/secure/attachment/12/a.png",
                },
              ],
            },
          }),
    ),
  );
  try {
    const p = await callTool(ctx.client, "df_comment_attachments", {
      issueKey: "TEST-1",
      attachmentIds: ["12"],
      presentation: "embedded",
    });
    expect(p.isError).toBe(true);
    expect(p.text).toContain("Filename wiki inseguro");
  } finally {
    await ctx.cleanup();
  }
});
