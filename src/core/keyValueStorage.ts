/** Structural subset of vscode.Memento so the stores stay vscode-free and testable. */
export interface KeyValueStorage {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): unknown;
}
