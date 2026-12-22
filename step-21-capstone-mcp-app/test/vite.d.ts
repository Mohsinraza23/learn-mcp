// The two things Vite adds that these tests use: a file's text (?raw), and
// many files at once (test/secrets.test.ts).
declare module "*?raw" {
  const text: string;
  export default text;
}
interface ImportMeta {
  glob<T>(patterns: string[], options: { query: string; import: string; eager: true }): Record<string, T>;
}
