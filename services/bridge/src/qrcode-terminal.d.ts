// qrcode-terminal 0.12 ships no types; this is the one call the bridge uses.
declare module "qrcode-terminal" {
  interface GenerateOptions {
    small?: boolean;
  }
  function generate(input: string, opts?: GenerateOptions, cb?: (output: string) => void): void;
  const qrcode: { generate: typeof generate };
  export default qrcode;
}
