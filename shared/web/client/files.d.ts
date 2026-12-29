export function typeOf(key: string): string;
/** Store a Buffer. Returns the key. */
export function put(key: string, data: Uint8Array, type?: string): Promise<string>;
export function get(key: string): Promise<Buffer | null>;
/** The file as a Response for a media route, or null. */
export function open(key: string, options?: { range?: string | null }): Promise<Response | null>;
export function remove(key: string): Promise<void>;
/** A signed https link for tools that fetch their input themselves. Free. */
export function share(key: string): Promise<string>;
export function unshare(key: string): Promise<void>;
export function linkIn(answer: unknown): string | undefined;
export function download(url: string, options?: { maxBytes?: number }): Promise<Buffer>;
