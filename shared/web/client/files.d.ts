export function typeOf(key: string): string;
/** Store a Buffer. Returns the key. */
export function put(key: string, data: Uint8Array, type?: string): Promise<string>;
export function get(key: string): Promise<Buffer | null>;
/** The file as a Response for a media route, or null. */
export function open(key: string, options?: { range?: string | null }): Promise<Response | null>;
export function remove(key: string): Promise<void>;
/** Bytes of one part of a large file; the last part may be smaller. */
export const PART: number;
export interface Part { part: number; etag: string; size: number }
export function startParts(key: string, type?: string): Promise<string>;
/** Store part `n`, counted from 1. */
export function putPart(key: string, id: string, n: number, data: Uint8Array): Promise<Part>;
export function joinParts(key: string, id: string, parts: Part[]): Promise<string>;
export function dropParts(key: string, id: string): Promise<void>;
/** A signed https link for tools that fetch their input themselves. Free. */
export function share(key: string): Promise<string>;
export function unshare(key: string): Promise<void>;
export function linkIn(answer: unknown): string | undefined;
export function download(url: string, options?: { maxBytes?: number }): Promise<Buffer>;
