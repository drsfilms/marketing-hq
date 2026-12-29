import type { Budget, Route } from "./index.js";
export const CUTOUT_USD: number;
/** The image models of models.json, those of the named steps first. */
export function imageModels(steps?: string[]): Record<string, { label: string; step?: string; resolution: string }>;
export function seedreamSize(width: number, height: number): string;
export function forgetPrices(): void;
export interface ImageOptions {
  /** A step in models.json, such as "ad.draft" or "ad.final". */
  step?: string;
  /** Another image model than the step's. */
  model?: string;
  prompt: string;
  /** https links. */
  images?: string[];
  width?: number;
  height?: number;
  /** An edit of the first input image that keeps its proportions. */
  keepShape?: boolean;
}
export function image(options: ImageOptions): Promise<Route<{ url?: string; data?: Buffer }>[]>;
export function makeImage(options: ImageOptions, how?: { key?: string; budget?: Budget }): Promise<{ data: Buffer; usd: number; model: string; provider: "venice" | "monid" }>;
export function imageUsd(options: Omit<ImageOptions, "prompt" | "images"> & { inputs?: number }): Promise<number>;
export function cutout(options: { image: string; subject?: string; width: number; height: number }): Route<{
  url: string;
  /** [left, top, right, bottom], 0 to 1. Undefined = the whole picture. */
  box?: [number, number, number, number];
  /** The picture without the subject. */
  base?: string;
}>[];
