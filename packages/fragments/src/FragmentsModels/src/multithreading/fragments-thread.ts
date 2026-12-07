import { VirtualFragmentsModel } from "../virtual-model";
import { Connection } from "./connection";
import { ThreadControllerManager } from "./thread-controllers/thread-controller-manager";

export class FragmentsThread {
  readonly actions: { [index: number]: any } = {};
  readonly list = new Map<string, VirtualFragmentsModel>();
  /** Set of model IDs currently being loaded (CREATE_MODEL in flight). */
  readonly loading = new Set<string>();
  /** Set of model IDs whose in-flight load should abort at the next yield. */
  readonly aborting = new Set<string>();
  /** Active AbortControllers for in-flight remote model fetches, keyed by modelId. */
  readonly abortControllers = new Map<string, AbortController>();

  // It registers all actions from multithreadingRequestClass
  readonly controllerManager = new ThreadControllerManager(this);

  private _connection?: Connection;

  get connection() {
    if (!this._connection) {
      throw new Error("Fragments: Connection not set");
    }
    return this._connection;
  }

  set connection(connection: Connection) {
    this._connection = connection;
  }

  useConnection(connection: MessagePort) {
    const handler = async (input: any) => {
      await this.actions[input.class](input);
    };
    this.connection = new Connection(handler);
    this.connection.init(connection);
  }

  getModel(id: string) {
    const model = this.list.get(id);
    if (!model) {
      throw new Error(`Fragments: Model not found: ${id}`);
    }
    return model;
  }
}

/** The worker's singleton connection handler. */
export const thread = new FragmentsThread();
// `window` is undefined in workers; guarding on it avoids the main
// thread accidentally registering this handler when the file gets
// pulled into the main bundle by a transitive import.
if (typeof window === "undefined") {
  globalThis.onmessage = (input: MessageEvent) => {
    thread.useConnection(input.data);
  };
}
