// What the bundler makes of the files imported from this folder.
declare module "*.scm" {
  /** The query's text. */
  const text: string;
  export default text;
}
declare module "*.toml" {
  const value: Record<string, unknown>;
  export default value;
}
