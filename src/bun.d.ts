declare var Bun: {
  Transpiler?: new (options: { loader: "ts"; target: "browser" }) => {
    transformSync(source: string): string;
  };
  build?: (options: {
    entrypoints: string[];
    target?: "browser";
    format?: "esm" | "cjs" | "iife";
    minify?: boolean;
    define?: Record<string, string>;
    write?: boolean;
  }) => Promise<{
    success: boolean;
    outputs: { text(): Promise<string> }[];
  }>;
} | undefined;

declare module "bun:sqlite" {
  export class Database {
    constructor(filename: string);
    exec(sql: string): void;
    close(): void;
  }
}
