/** English interface text helpers. Timeline contents may use any Unicode text. */
type Values = Record<string, string | number>;

function fill(text: string, values?: Values): string {
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? String(values[name]) : match);
}

export function interpolate(text: string, values?: Values): string {
  return fill(text, values);
}

export function pluralize(one: string, other: string, count: number, values?: Values): string {
  return fill(count === 1 ? one : other, { count: count.toLocaleString('en'), ...values });
}

