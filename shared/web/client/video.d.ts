import type { Budget, Route } from "./index.js";
export interface VideoOptions {
  /** A step in models.json, such as "ugc.clip". */
  step?: string;
  /** Another video model than the step's. */
  model?: string;
  /** Names the input files @Image1, @Image2 … and @Audio1. */
  prompt: string;
  /** https links to pictures of who and what is in the clip. */
  images?: string[];
  /** Instead of `images`: the clip starts with this picture. */
  firstFrame?: string;
  /** A recording whose voice and timing the clip follows. */
  audio?: string;
  /** Whole seconds, 4 to 30. */
  seconds: number;
  aspect?: string;
  sound?: boolean;
}
export type Clip = { url?: string; data?: Buffer };
export interface Film { data: Buffer; usd: number; provider: "venice" | "monid"; /** Its name in models.json, or that of a `talkingPhoto` route. */ model: string }
export function forgetQuotes(): void;
/** The model that a step asks first. */
export function videoModel(step?: string): string;
export function video(options: VideoOptions, how?: { key?: string }): Promise<Route<Clip>[]>;
/** Dollars a second at the first provider of `talkingPhoto`. */
export const TALKING_USD: number;
/** A photo that speaks a recording, lips and all. */
export function talkingPhoto(options: { image: string; audio: string; seconds: number; prompt?: string }): Route<Clip>[];
/** Ask the routes in order and fetch the clip. */
export function film(routes: Route<Clip>[], how?: { key?: string; budget?: Budget }): Promise<Film>;
export function makeVideo(options: VideoOptions, how?: { key?: string; budget?: Budget }): Promise<Film>;
export function videoUsd(options: Omit<VideoOptions, "prompt"> & { prompt?: string }): Promise<number>;
