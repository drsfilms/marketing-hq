/** One JSON request to a CMS. With `missing`, a 404 is null instead of an error. */
export async function cmsJson<T>(who: string, url: string | URL, init: RequestInit = {}, options: { missing?: boolean } = {}): Promise<T | null> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  const text = await response.text();
  if (response.status === 404 && options.missing) return null;
  if (!response.ok) throw new Error(`${who} answered ${response.status} to ${init.method ?? "GET"} ${new URL(url).pathname}: ${text.slice(0, 500)}`);
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${who} did not answer with JSON at ${new URL(url).origin}. Check its address.`);
  }
}
