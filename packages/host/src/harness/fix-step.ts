/** The step that fixes a harness, in words that hold in a chat on a local and on a remote host. */
export const fixStep = (name: string, action: "install it" | "sign in") =>
  `Open Settings, then Models: the ${name} card says how to ${action}.`;

/** Why a bot on that harness cannot have the web browser on. */
export const noBrowser = (name: string) =>
  `${name} cannot confine a bot's shell, which a bot with the web browser on needs. Switch the browser off, or run the bot on Claude.`;
