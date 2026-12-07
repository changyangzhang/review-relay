// The header of a run's progress.log: "#<pr> <title>", then "  <author> · <head> · effort <effort> · <model>".
// A stop requested in the second before the run writes it lands above it, so it is found by shape, not by line number.
export function headerLines(text) {
  const lines = (text ?? "").split("\n");
  const i = lines.findIndex((l) => /^#\d+ /.test(l));
  return i < 0 ? { title: "", meta: "" } : { title: lines[i], meta: lines[i + 1] ?? "" };
}
