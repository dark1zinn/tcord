/** With `{ type: "text" }`, the bundler puts the file into the program. */
declare module "*.po" {
  const text: string;
  export default text;
}
