// The one Worker in front of every web app: login, public paths, scheduled jobs, keys and the container's life.
// `shared/web/app.mjs` copies it next to an app's app.json. Edit it here, never in the copy.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import app from "./app.json";
import { FILES_HOST, credential, due, fileRequest, isPublic } from "./lib.js";
import { Runner } from "./runner.js";

const container = (env) => env.APP.getByName("app");

export default {
  async fetch(request, env, ctx) {
    const headers = new Headers(request.headers);
    headers.delete("x-forwarded-email"); // only this Worker may say who is signed in
    if (!isPublic(new URL(request.url).pathname, app.publicPaths)) {
      if (!ctx.access) return new Response("Turn on Cloudflare Access for this Worker to use the app.", { status: 403 });
      const email = (await ctx.access.getIdentity())?.email;
      if (email) headers.set("x-forwarded-email", email);
    }
    return container(env).fetch(new Request(request, { headers }));
  },

  async scheduled(event, env) {
    const names = (app.jobs || []).filter((job) => due(job, event.scheduledTime)).map((job) => job.name);
    if (names.length) await container(env).schedule(names);
  },
};

export class AppContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.runner = new Runner(ctx, env, app);
  }
  fetch(request) { return this.runner.fetch(request); }
  schedule(names) { return this.runner.schedule(names); }
  alarm() { return this.runner.alarm(); }
}

/** The app's R2 bucket, as plain HTTP for the container only. The traffic stays on the machine. */
export class Files extends WorkerEntrypoint {
  fetch(request) {
    if (new URL(request.url).hostname !== FILES_HOST) return new Response("Forbidden", { status: 403 });
    return fileRequest(this.env.FILES, request);
  }
}

/** Requests from the container to the keyed hosts pass through here. */
export class Outbound extends WorkerEntrypoint {
  fetch(request) {
    const key = credential(new URL(request.url), this.env);
    const headers = new Headers(request.headers);
    if (key) headers.set("authorization", `Bearer ${key.trim()}`);
    return fetch(new Request(request, { headers, redirect: "manual" }));
  }
}
