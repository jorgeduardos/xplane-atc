// Dependency-free so the renderer can import the type (no navdata/node types).
export interface ToolCallRecord {
  name: string;
  argsRaw: string;
  ok: boolean;
  errorCode: string | null;
  atMs: number;
}
