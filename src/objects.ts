/** The slice of FleetWorkspace the CLI uses, so tests can pass a fake. */
export interface FleetLike {
  checkIn(agent: string, machine: string, doing: string): Promise<void>;
  writeHandoff(agent: string, topic: string, content: string): Promise<string>;
  listHandoffs(since?: string): Promise<Array<{ key: string; agent: string; topic: string; writtenAt: string; content: string }>>;
  fleetStatus(): Promise<Array<{ agent: string; machine: string; doing: string; at: string }>>;
}

/** Object access next to the workspace API, so `get`, `put`, `mirror`, and the allow-list do not go through a shell. */
export interface ObjectsLike {
  put(key: string, body: string | Uint8Array): Promise<unknown>;
  get(key: string): Promise<Uint8Array>;
  /** Keys and sub-prefixes (ending in a slash) under a slash-terminated prefix; its own level only unless `recursive` is set. */
  list(prefix: string, recursive?: boolean): Promise<string[]>;
}
