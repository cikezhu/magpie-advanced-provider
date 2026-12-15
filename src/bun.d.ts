declare var Bun: {
  Transpiler?: new (options: { loader: "ts"; target: "browser" }) => {
    transformSync(source: string): string;
  };
} | undefined;

declare module "bun:sqlite" {
  export class Database {
    constructor(filename: string);
    exec(sql: string): void;
    close(): void;
  }
}
