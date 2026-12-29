/** The step that fixes a harness, in words that hold in a chat on a local and on a remote host. */
export const fixStep = (name: string, action: "install it" | "sign in") =>
  `Open Settings, then Models: the ${name} card says how to ${action}.`;
