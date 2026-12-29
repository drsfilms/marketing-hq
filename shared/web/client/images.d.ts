import type { Route } from "./index.js";
export const IMAGE_MODELS: Record<string, { label: string; usd: number; perInput: number }>;
export const CUTOUT_USD: number;
export function seedreamSize(width: number, height: number): string;
export function image(options: { model?: string; prompt: string; images?: string[]; width?: number; height?: number }): Route<{ url: string }>[];
export function cutout(options: { image: string; subject?: string; width: number; height: number }): Route<{
  url: string;
  /** [left, top, right, bottom], 0 to 1. Undefined = the whole picture. */
  box?: [number, number, number, number];
  /** The picture without the subject. */
  base?: string;
}>[];
