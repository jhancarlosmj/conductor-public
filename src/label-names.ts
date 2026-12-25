// How the Conductor tells two label names apart (jhancarlosmj/conductor#65):
// as GitHub does, regardless of case, so `Ready-For-Agent` on an issue is the
// ready label `ready-for-agent` of the configuration. Every comparison of a
// label name, in the core and in the panel, goes through here; the panel reads
// it through panel-reads.ts. It imports nothing, so any module may load it.

/** The form of a label name two names share when GitHub takes them for one label. */
export const labelKey = (name: string): string => name.toLowerCase();

/** Whether `a` and `b` name one label on GitHub. */
export const sameLabel = (a: string, b: string): boolean => labelKey(a) === labelKey(b);

/** Whether `name` is in the namespace `namespace`, as `agent:new` is in `agent`, whatever its case. */
export const inNamespace = (name: string, namespace: string): boolean =>
  labelKey(name).startsWith(`${labelKey(namespace)}:`);

/** Whether `labels` holds the label `name`, whatever its case there. */
export const hasLabel = (labels: readonly string[], name: string): boolean =>
  labels.some((label) => sameLabel(label, name));
