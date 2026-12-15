import { lstat, realpath, open } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
export const ATTACHMENT_LIMIT = 10 * 1024 * 1024;
const mimes: Record<string, string> = {
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".md": "text/markdown",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export interface UploadFile {
  path: string;
  filename: string;
  mimeType: string;
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
}
/** Metadata only: previews never open file contents. Reject symlinks, devices and known secret locations. */
export async function inspectUploadPaths(
  paths: string[],
): Promise<UploadFile[]> {
  if (
    !paths.length ||
    paths.length > 10 ||
    new Set(paths).size !== paths.length
  )
    throw new Error("Selecciona de 1 a 10 paths explicitos sin duplicados");
  const files: UploadFile[] = [];
  for (const path of paths) {
    if (!isAbsolute(path) || path !== resolve(path))
      throw new Error(
        "paths debe contener rutas absolutas canonicas explicitas del usuario",
      );
    const filename = basename(path);
    const mimeType = mimes[extname(filename).toLowerCase()];
    if (
      !mimeType ||
      filename.length > 180 ||
      !/^[\p{L}\p{N}][\p{L}\p{N} ._()-]*$/u.test(filename)
    )
      throw new Error("Filename o MIME no permitido");
    if (
      /(?:^|\/)(?:\.[^/]+|node_modules|credentials|secrets)(?:\/|$)/i.test(
        path,
      ) ||
      /(?:credentials?|secrets?|passwords?|tokens?|private[._ -]?key|id_rsa|id_ed25519|\.env)(?:[._ -]|$)/i.test(
        filename,
      ) ||
      /^(?:config|settings)\.json$/i.test(filename)
    )
      throw new Error("No se permiten credenciales ni ubicaciones privadas");
    if ((await realpath(path)) !== path)
      throw new Error("No se permiten symlinks");
    const st = await lstat(path);
    if (!st.isFile() || st.nlink !== 1 || st.size > ATTACHMENT_LIMIT)
      throw new Error("Solo archivos regulares sin hardlinks de hasta 10 MiB");
    files.push({
      path,
      filename,
      mimeType,
      size: st.size,
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    });
  }
  if (files.reduce((n, f) => n + f.size, 0) > 20 * 1024 * 1024)
    throw new Error("Lote excede 20 MiB");
  return files;
}
export async function readUploadFile(file: UploadFile): Promise<Buffer> {
  const handle = await open(
    file.path,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      st.size !== file.size ||
      st.dev !== file.dev ||
      st.ino !== file.ino ||
      st.mtimeMs !== file.mtimeMs ||
      st.ctimeMs !== file.ctimeMs ||
      st.nlink !== 1
    )
      throw new Error("Archivo cambio desde preview");
    const bytes = Buffer.alloc(file.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const r = await handle.read(bytes, length, bytes.length - length, null);
      if (!r.bytesRead) break;
      length += r.bytesRead;
    }
    const after = await handle.stat();
    if (
      length !== file.size ||
      after.mtimeMs !== file.mtimeMs ||
      after.ctimeMs !== file.ctimeMs
    )
      throw new Error("Archivo cambio durante lectura");
    const data = bytes.subarray(0, length);
    if (
      /-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----|(?:api[_-]?(?:token|key)|password|client_secret|access[_-]?token|token|pat)["']?\s*[=:]\s*["']?\S{6,}/i.test(
        data.toString("utf8"),
      )
    )
      throw new Error("Contenido parece credenciales: subida bloqueada");
    return data;
  } finally {
    await handle.close();
  }
}
