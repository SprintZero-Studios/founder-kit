import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The one set of redaction cases. The plugin's unit tests run it against scripts/lib/redact.mjs; a
// server with its own copy of the rules runs it against that copy, so the two copies can't drift: a
// case one copy fails fails CI.

type TextCase = { name: string; in: string; out: string };
type JsonCase = { name: string; in: unknown; out: unknown };
type Cases = { text: TextCase[]; unchanged: string[]; json: JsonCase[]; names: { secret: string[]; notSecret: string[] } };

export type RedactImpl = {
  redact: (text: string) => string;
  redactJson: (value: unknown) => unknown;
  isSecretName: (name: string) => boolean;
};

/** `{{S*N}}` → S repeated N times, in every string of the fixture. */
function expand(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\{\{([^*}]+)\*(\d+)\}\}/g, (_, s: string, n: string) => s.repeat(Number(n)));
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  return value;
}

export function loadRedactionCases(): Cases {
  const raw = JSON.parse(readFileSync(new URL("./redaction-cases.json", import.meta.url), "utf8")) as Cases & { $comment?: string };
  return expand({ text: raw.text, unchanged: raw.unchanged, json: raw.json, names: raw.names }) as Cases;
}

/** Runs every fixture case against one copy of the redaction rules. */
export function runRedactionCases(label: string, impl: RedactImpl): void {
  const cases = loadRedactionCases();

  describe(`${label}: shared redaction cases`, () => {
    it("has cases in every section", () => {
      expect(cases.text.length).toBeGreaterThan(0);
      expect(cases.unchanged.length).toBeGreaterThan(0);
      expect(cases.json.length).toBeGreaterThan(0);
      expect(cases.names.secret.length).toBeGreaterThan(0);
      expect(cases.names.notSecret.length).toBeGreaterThan(0);
    });

    for (const c of cases.text) {
      it(`text: ${c.name}`, () => {
        const out = impl.redact(c.in);
        expect(out).toBe(c.out);
        // Redacting twice changes nothing (the plugin re-checks a cut task with this).
        expect(impl.redact(out)).toBe(out);
      });
    }

    for (const text of cases.unchanged) {
      it(`unchanged: ${JSON.stringify(text).slice(0, 60)}`, () => {
        expect(impl.redact(text)).toBe(text);
      });
    }

    for (const c of cases.json) {
      it(`json: ${c.name}`, () => {
        expect(impl.redactJson(c.in)).toEqual(c.out);
      });
    }

    it("names that are secrets", () => {
      for (const n of cases.names.secret) expect([n, impl.isSecretName(n)]).toEqual([n, true]);
    });

    it("names that aren't", () => {
      for (const n of cases.names.notSecret) expect([n, impl.isSecretName(n)]).toEqual([n, false]);
    });
  });
}
