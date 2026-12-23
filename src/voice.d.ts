// The speech service's files are bundled into the daemon as text (see src/jarvis.ts), so an
// installed copy can set the service up without this repository.
declare module "*.py" {
  const text: string;
  export default text;
}
declare module "*.lock" {
  const text: string;
  export default text;
}
declare module "*.txt" {
  const text: string;
  export default text;
}
