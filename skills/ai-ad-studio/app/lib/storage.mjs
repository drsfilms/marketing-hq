// The images of the ads: `uploads/` (what people bring) and `ads/<id>/` (what the app makes). In R2 on Cloudflare,
// in FILES_DIR elsewhere; the shared client does the work.
export { get, open, put, remove, share, unshare } from "@app/client/files";

/** Only the app's own images may be asked for by name. */
export const isMedia = (key) => /^(uploads|ads)\/[\w./-]+$/.test(key || "") && !key.includes("..");
export const isUpload = (key) => /^uploads\/[\w.-]+$/.test(key || "");
