// Text files are bundled into the program as strings.
declare module "*.txt" {
  const text: string;
  export default text;
}
