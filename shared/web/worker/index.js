// The one Worker in front of every web app: login, public paths, scheduled jobs, keys and the container's life.
// `shared/web/app.mjs` copies it next to an app's app.json. Edit it here, never in the copy.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import app from "./app.json";
import { APP_HOST, FILES_HOST, SANDBOX_HOST, due, fileRequest, fromElsewhere, inTime, isPublic, ready, withKey } from "./lib.js";
import { Runner } from "./runner.js";
import { SandboxRunner } from "./sandbox.js";

const container = (env) => env.APP.getByName("app");

export default {
  async fetch(request, env, ctx) {
    const headers = new Headers(request.headers);
    for (const name of ["x-forwarded-email", "x-sandbox"]) headers.delete(name); // only this Worker may say who is asking
    const path = new URL(request.url).pathname;
    const [, late] = Object.entries(app.webhooks || {}).find(([pattern]) => isPublic(path, [pattern])) || [];
    if (late) {
      // The sender may hang up while the container starts. The body is read first, so the request still arrives.
      const answer = container(env).fetch(new Request(request, { headers, body: request.body && (await request.arrayBuffer()) }));
      return inTime(answer, late, ctx);
    }
    if (!isPublic(path, app.publicPaths)) {
      if (!ctx.access) return new Response("Turn on Cloudflare Access for this Worker to use the app.", { status: 403 });
      if (fromElsewhere(request)) return new Response("Not from another site.", { status: 403 });
      const email = (await ctx.access.getIdentity())?.email;
      if (email) headers.set("x-forwarded-email", email);
    }
    return container(env).fetch(new Request(request, { headers }));
  },

  async scheduled(event, env) {
    const names = (app.jobs || []).filter((job) => due(job, event.scheduledTime) && ready(job, env)).map((job) => job.name);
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
    const headers = withKey(new URL(request.url), request.headers, this.env);
    return fetch(new Request(request, { headers, redirect: "manual" }));
  }
}

// --- sandboxes, for apps with `sandbox` in app.json ---

export class Sandbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.runner = new SandboxRunner(ctx, app);
  }
  fetch(request) { return this.runner.fetch(new URL(request.url).pathname.split("/")[1], request); }
  alarm() { return this.runner.alarm(); }
}

/** The app's way to its sandboxes: http://sandbox.internal/<name>/<action>. */
export class Sandboxes extends WorkerEntrypoint {
  fetch(request) {
    const url = new URL(request.url);
    const [, name] = /^\/([a-z0-9-]{1,60})\//.exec(url.pathname) || [];
    if (url.hostname !== SANDBOX_HOST || !name) return new Response("Forbidden", { status: 403 });
    return this.env.SANDBOX.getByName(name).fetch(request);
  }
}

/** A sandbox's way to the app: only paths under /sandbox/, marked with the name of the sandbox that asks. */
export class FromSandbox extends WorkerEntrypoint {
  fetch(request) {
    const url = new URL(request.url);
    if (url.hostname !== APP_HOST || !url.pathname.startsWith("/sandbox/")) return new Response("Forbidden", { status: 403 });
    const headers = new Headers(request.headers);
    headers.delete("x-forwarded-email");
    headers.set("x-sandbox", this.ctx.props.name);
    return container(this.env).fetch(new Request(request, { headers }));
  }
}
