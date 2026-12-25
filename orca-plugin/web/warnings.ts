// What the page drops of what the view drew, as Orca warns of the props it drops: each
// warning once, in the order it first happened.
const pending = new Set<string>();

export const warn = (message: string): void => {
  pending.add(message);
};

/** The warnings since the last call, each once. */
export const takeWarnings = (): string[] => {
  const taken = [...pending];
  pending.clear();
  return taken;
};
