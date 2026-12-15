import { afterEach, expect, it, vi } from "vitest";
import {
  writeFile,
  readFile,
  realpath,
  symlink,
  link,
  truncate,
  rm,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { createTestClient, callTool } from "./helpers.js";
import { Storage } from "../lib/storage.js";
import {
  inspectUploadPaths,
  readUploadFile,
} from "../lib/jira/attachment-files.js";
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
const attachment = {
  id: "12",
  filename: "a.txt",
  size: 3,
  mimeType: "text/plain",
  content: "https://jira.invalid/secure/attachment/12/a.txt",
};
it("reads Cloud /jira attachment content URLs documented by Atlassian", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) =>
      String(input).includes("?fields=")
        ? Response.json({
            key: "TEST-1",
            fields: {
              attachment: [
                {
                  ...attachment,
                  content:
                    "https://jira.invalid/jira/rest/api/3/attachment/content/12",
                },
              ],
            },
          })
        : new Response("abc"),
    ),
  );
  try {
    const r = await callTool(ctx.client, "df_read_attachment", {
      issueKey: "TEST-1",
      attachmentId: "12",
    });
    expect(r.isError, r.text).toBeFalsy();
    const value = JSON.parse(r.text);
    await rm(dirname(value.path), { recursive: true });
  } finally {
    await ctx.cleanup();
  }
});
it("reads Server/DC context-path content with PAT and no ownership request", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
    ...config,
    jiraUrl: "https://jira.invalid/jira",
    jiraType: "server",
    jiraApiVersion: "2",
    jiraAuth: { type: "server", pat: "server-test" },
  });
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer server-test",
    );
    const url = String(input);
    expect(url).not.toContain("/myself");
    return url.includes("?fields=")
      ? Response.json({
          key: "TEST-1",
          fields: {
            attachment: [
              {
                ...attachment,
                content: "https://jira.invalid/jira/secure/attachment/12/a.txt",
              },
            ],
          },
        })
      : new Response("abc");
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const r = await callTool(ctx.client, "df_read_attachment", {
      issueKey: "TEST-1",
      attachmentId: "12",
    });
    expect(r.isError, r.text).toBeFalsy();
    const value = JSON.parse(r.text);
    expect(value.text).toBe("abc");
    await rm(dirname(value.path), { recursive: true });
    expect(String(fetcher.mock.calls[0][0])).toContain(
      "/jira/rest/api/2/issue/TEST-1?fields=attachment",
    );
  } finally {
    await ctx.cleanup();
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("follows a trusted Cloud attachment CDN redirect without forwarding Jira authorization", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("?fields="))
      return Response.json({
        key: "TEST-1",
        fields: { attachment: [attachment] },
      });
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (url.startsWith("https://jira.invalid/secure/")) {
      expect(new Headers(init?.headers).get("Authorization")).toMatch(
        /^Basic /,
      );
      return new Response(null, {
        status: 303,
        headers: { location: "https://api.media.atlassian.com/file/signed" },
      });
    }
    expect(url).toBe("https://api.media.atlassian.com/file/signed");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    return new Response("abc");
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const r = await callTool(ctx.client, "df_read_attachment", {
      issueKey: "TEST-1",
      attachmentId: "12",
    });
    expect(r.isError, r.text).toBeFalsy();
    const value = JSON.parse(r.text);
    expect(value.text).toBe("abc");
    expect(await readFile(value.path, "utf8")).toBe("abc");
    await rm(dirname(value.path), { recursive: true });
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    await ctx.cleanup();
  }
});
it.each([
  "http://jira.invalid/secure/attachment/12/a.txt",
  "https://evil.invalid/a",
  "https://api.media.atlassian.com.evil.invalid/a",
  "https://127.0.0.1/a",
  "https://api.media.atlassian.com:444/a",
  "https://user:pass@api.media.atlassian.com/a",
])("blocks redirect to %s before making a request", async (location) => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const fetcher = vi.fn(async (input: unknown) =>
    String(input).includes("?fields=")
      ? Response.json({ key: "TEST-1", fields: { attachment: [attachment] } })
      : new Response(null, { status: 302, headers: { location } }),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    expect(
      (
        await callTool(ctx.client, "df_read_attachment", {
          issueKey: "TEST-1",
          attachmentId: "12",
        })
      ).isError,
    ).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    await ctx.cleanup();
  }
});
it.each([
  "https://evil.invalid/file",
  "https://jira.invalid/rest/api/3/myself",
  "https://jira.invalid/secure/attachment/99/a.txt",
])(
  "rejects unverified initial content URL %s without downloading",
  async (content) => {
    const ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
    const fetcher = vi.fn(async () =>
      Response.json({
        key: "TEST-1",
        fields: { attachment: [{ ...attachment, content }] },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    try {
      expect(
        (
          await callTool(ctx.client, "df_read_attachment", {
            issueKey: "TEST-1",
            attachmentId: "12",
          })
        ).isError,
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      await ctx.cleanup();
    }
  },
);
it.each(["metadata", "header", "stream", "mismatch"] as const)(
  "enforces download size via %s",
  async (mode) => {
    const ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
    let cancelled = false;
    const fetcher = vi.fn(async (input: unknown) => {
      if (String(input).includes("?fields="))
        return Response.json({
          key: "TEST-1",
          fields: {
            attachment: [
              {
                ...attachment,
                size: mode === "metadata" ? 100 * 1024 * 1024 + 1 : 3,
              },
            ],
          },
        });
      if (mode === "header")
        return new Response("abc", {
          headers: { "content-length": String(100 * 1024 * 1024 + 1) },
        });
      if (mode === "mismatch") return new Response("ab");
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const r = await callTool(ctx.client, "df_read_attachment", {
        issueKey: "TEST-1",
        attachmentId: "12",
      });
      expect(r.isError).toBe(true);
      if (mode === "metadata") expect(fetcher).toHaveBeenCalledTimes(1);
      if (mode === "stream") expect(cancelled).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  },
);
it("stores PDF bytes locally without claiming extraction or OCR", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) =>
      String(input).includes("?fields=")
        ? Response.json({
            key: "TEST-1",
            fields: {
              attachment: [
                {
                  ...attachment,
                  filename: "../unsafe.pdf",
                  mimeType: "application/pdf",
                },
              ],
            },
          })
        : new Response("pdf"),
    ),
  );
  try {
    const r = await callTool(ctx.client, "df_read_attachment", {
      issueKey: "TEST-1",
      attachmentId: "12",
    });
    const value = JSON.parse(r.text);
    expect(value.extraction).toBe("not-supported");
    expect(value.text).toBeUndefined();
    expect(value.path).toMatch(/devflow-attachment-[^/]+\/attachment.pdf$/);
    expect(await readFile(value.path, "utf8")).toBe("pdf");
    await rm(dirname(value.path), { recursive: true });
  } finally {
    await ctx.cleanup();
  }
});
it("does not trust image MIME without matching safe raster signature", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) =>
      String(input).includes("?fields=")
        ? Response.json({
            key: "TEST-1",
            fields: {
              attachment: [
                { ...attachment, filename: "a.png", mimeType: "image/png" },
              ],
            },
          })
        : new Response("abc"),
    ),
  );
  try {
    const r = await ctx.client.callTool({
      name: "df_read_attachment",
      arguments: { issueKey: "TEST-1", attachmentId: "12" },
    });
    const content = r.content as Array<{ type: string; text: string }>;
    expect(content.some((c) => c.type === "image")).toBe(false);
    const value = JSON.parse(content[0].text);
    expect(value.extraction).toBe("not-supported");
    await rm(dirname(value.path), { recursive: true });
  } finally {
    await ctx.cleanup();
  }
});
it.each(["cloud", "server"] as const)(
  "blocks writes without verifiable %s owner even when display names match",
  async (type) => {
    const ctx = await createTestClient();
    vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue({
      ...config,
      jiraType: type,
      jiraApiVersion: type === "cloud" ? "3" : "2",
    });
    const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
      expect(init?.method).not.toBe("POST");
      return String(input).endsWith("/myself")
        ? Response.json({ displayName: "Same" })
        : Response.json({
            key: "TEST-1",
            fields: {
              assignee: { displayName: "Same" },
              attachment: [attachment],
            },
          });
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      for (const tool of ["df_upload_attachments", "df_comment_attachments"]) {
        const r = await callTool(ctx.client, tool, {
          issueKey: "TEST-1",
          paths: ["/explicit/a.txt"],
          attachmentIds: ["12"],
          confirm: true,
        });
        expect(r.isError).toBe(true);
      }
      expect(
        fetcher.mock.calls.every(
          ([, init]) =>
            !(init as RequestInit)?.method ||
            (init as RequestInit)?.method === "GET",
        ),
      ).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  },
);
it("rejects directories, symlinks, hardlinks, secret names, unsupported MIME, oversized and changed files", async () => {
  const ctx = await createTestClient();
  const dir = await realpath(ctx.tempDir);
  const path = join(dir, "a.txt");
  await writeFile(path, "abc");
  try {
    const [file] = await inspectUploadPaths([path]);
    await writeFile(path, "changed");
    await expect(readUploadFile(file)).rejects.toThrow("cambio");
    const symbolic = join(dir, "symbolic.txt");
    await symlink(path, symbolic);
    await expect(inspectUploadPaths([symbolic])).rejects.toThrow("symlinks");
    const hard = join(dir, "hard.txt");
    await link(path, hard);
    await expect(inspectUploadPaths([hard])).rejects.toThrow("regulares");
    await rm(hard);
    for (const name of [
      "credentials.json",
      ".env.txt",
      "api-token.txt",
      "config.json",
      "code.exe",
      "bad[link].txt",
    ]) {
      const target = join(dir, name);
      await writeFile(target, "abc");
      await expect(inspectUploadPaths([target])).rejects.toThrow();
    }
    await expect(inspectUploadPaths([dir])).rejects.toThrow();
    await expect(inspectUploadPaths(["relative.txt"])).rejects.toThrow();
    await expect(inspectUploadPaths([path, path])).rejects.toThrow();
    await truncate(path, 10 * 1024 * 1024 + 1);
    await expect(inspectUploadPaths([path])).rejects.toThrow("10 MiB");
  } finally {
    await ctx.cleanup();
  }
});
it("reports verified partial upload and uncertain second POST without retry or comment", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const paths = [
    join(await realpath(ctx.tempDir), "one.txt"),
    join(await realpath(ctx.tempDir), "two.txt"),
  ];
  await Promise.all(paths.map((p) => writeFile(p, "abc")));
  let posts = 0;
  const attachments: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/myself"))
        return Response.json({ accountId: "me" });
      if (init?.method === "POST") {
        posts++;
        expect(String(input)).toMatch(/\/attachments$/);
        if (posts === 2) throw new Error("connection lost");
        const a = { ...attachment, id: "21", filename: "one.txt" };
        attachments.push(a);
        return Response.json([a]);
      }
      return Response.json({
        key: "TEST-1",
        fields: { assignee: { accountId: "me" }, attachment: attachments },
      });
    }),
  );
  try {
    const args = { issueKey: "TEST-1", paths };
    const p = await callTool(ctx.client, "df_upload_attachments", args);
    const confirmationToken = JSON.parse(p.text).confirmationToken;
    const r = await callTool(ctx.client, "df_upload_attachments", {
      ...args,
      confirm: true,
      confirmationToken,
    });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.text)).toMatchObject({
      success: false,
      possiblyUploaded: true,
      attemptedPath: paths[1],
      uploaded: [{ id: "21", verified: true }],
    });
    expect(posts).toBe(2);
    await callTool(ctx.client, "df_upload_attachments", {
      ...args,
      confirm: true,
      confirmationToken,
    });
    expect(posts).toBe(2);
  } finally {
    await ctx.cleanup();
  }
});
it("reports a posted comment as unverified when readback differs and consumes its token", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  let posts = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/myself"))
        return Response.json({ accountId: "me" });
      if (init?.method === "POST") {
        posts++;
        return Response.json({ id: "55" });
      }
      if (String(input).endsWith("/comment/55"))
        return Response.json({ id: "55", body: "unexpected" });
      return Response.json({
        key: "TEST-1",
        fields: { assignee: { accountId: "me" }, attachment: [attachment] },
      });
    }),
  );
  try {
    const args = { issueKey: "TEST-1", attachmentIds: ["12"] };
    const p = await callTool(ctx.client, "df_comment_attachments", args);
    const confirmationToken = JSON.parse(p.text).confirmationToken;
    const r = await callTool(ctx.client, "df_comment_attachments", {
      ...args,
      confirm: true,
      confirmationToken,
    });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.text)).toMatchObject({
      success: false,
      submitted: true,
      commentId: "55",
    });
    await callTool(ctx.client, "df_comment_attachments", {
      ...args,
      confirm: true,
      confirmationToken,
    });
    expect(posts).toBe(1);
  } finally {
    await ctx.cleanup();
  }
});
it("rejects changed comment payloads, expired previews and foreign attachment IDs without POST", async () => {
  const ctx = await createTestClient();
  vi.spyOn(Storage.prototype, "resolveProject").mockResolvedValue(config);
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    expect(init?.method).not.toBe("POST");
    return String(input).endsWith("/myself")
      ? Response.json({ accountId: "me" })
      : Response.json({
          key: "TEST-1",
          fields: { assignee: { accountId: "me" }, attachment: [attachment] },
        });
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const args = { issueKey: "TEST-1", attachmentIds: ["12"], body: "first" };
    const p = await callTool(ctx.client, "df_comment_attachments", args);
    const confirmationToken = JSON.parse(p.text).confirmationToken;
    expect(
      (
        await callTool(ctx.client, "df_comment_attachments", {
          ...args,
          body: "changed",
          confirm: true,
          confirmationToken,
        })
      ).isError,
    ).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
    expect(
      (
        await callTool(ctx.client, "df_comment_attachments", {
          ...args,
          confirm: true,
          confirmationToken,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callTool(ctx.client, "df_comment_attachments", {
          ...args,
          attachmentIds: ["99"],
        })
      ).isError,
    ).toBe(true);
  } finally {
    await ctx.cleanup();
  }
});
