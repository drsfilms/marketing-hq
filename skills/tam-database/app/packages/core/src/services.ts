import { tools as paid, type ToolsClient } from "./tools";

/** The paid lookups an app process may use. Tests pass a stand-in. */
export class Services {
  constructor(readonly tools: ToolsClient = paid) {}
}
