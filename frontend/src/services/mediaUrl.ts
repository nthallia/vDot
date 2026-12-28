/** Create a streaming URL for local project media without copying it to memory. */
export function getMediaPlaybackUrl(filePath: string): string {
  if (/^(blob:|data:|https?:|media-file:)/i.test(filePath)) return filePath;

  const tauriFileApi = window.fileAPI?.getMediaURL;
  if (tauriFileApi) return tauriFileApi(filePath);

  const tauriConvertFileSrc = (window as any).__TAURI__?.core?.convertFileSrc;
  if (typeof tauriConvertFileSrc === "function") {
    return tauriConvertFileSrc(normalizeLocalFilePath(filePath));
  }

  if (filePath.startsWith("file:///")) return filePath;
  return `file:///${filePath.replace(/\\/g, "/")}`;
}

function normalizeLocalFilePath(value: string): string {
  if (!value.startsWith("file://")) return value;

  try {
    const url = new URL(value);
    let path = decodeURIComponent(url.pathname);
    if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
    if (url.hostname) return `\\\\${url.hostname}${path.replace(/\//g, "\\")}`;
    return path.replace(/\//g, "\\");
  } catch {
    return value;
  }
}
