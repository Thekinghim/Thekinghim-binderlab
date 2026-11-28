/**
 * En liten räknare för verktyget rakna: + − * / ( ), procent och unärt minus. Ingen eval.
 * Tal får skrivas med mellanslag (eller smalt mellanslag) som tusentalsavgränsare och
 * komma som decimaltecken ("4 280,50"). "×" och "÷" och "−" godtas. "%" efter ett tal
 * betyder hundradelar (25 % = 0,25).
 */

export class CalculatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CalculatorError";
  }
}

type Tok = { t: "num"; v: number } | { t: "op"; v: string };

function lex(input: string): Tok[] {
  const s = input
    .replace(/[×xX]/g, "*")
    .replace(/÷/g, "/")
    .replace(/[−–]/g, "-")
    .replace(/kr|st|pack/gi, " ");
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "," && /[0-9]/.test(s[i + 1] ?? "")) || c === ".") {
      let j = i;
      let text = "";
      // Siffror, decimaltecken och tusentalsmellanslag (mellanslag följt av tre siffror).
      while (j < s.length) {
        const ch = s[j]!;
        if (/[0-9]/.test(ch)) {
          text += ch;
          j++;
        } else if ((ch === "," || ch === ".") && /[0-9]/.test(s[j + 1] ?? "")) {
          text += ".";
          j++;
        } else if (/[\s  ]/.test(ch) && /^[0-9]{3}(?![0-9])/.test(s.slice(j + 1))) {
          j++;
        } else break;
      }
      if ((text.match(/\./g) ?? []).length > 1) throw new CalculatorError(`Ogiltigt tal: ${text}`);
      out.push({ t: "num", v: Number(text) });
      i = j;
      continue;
    }
    if ("+-*/()%".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    throw new CalculatorError(`Tecknet "${c}" går inte att räkna med.`);
  }
  return out;
}

/** Räknar uttrycket. Kastar CalculatorError vid fel eller division med noll. */
export function evaluateExpression(input: string): number {
  const toks = lex(input);
  let pos = 0;
  const peek = () => toks[pos];
  const isOp = (v: string) => {
    const t = peek();
    return t?.t === "op" && t.v === v;
  };
  function primary(): number {
    const t = peek();
    if (!t) throw new CalculatorError("Uttrycket tar slut för tidigt.");
    if (t.t === "op" && t.v === "-") {
      pos++;
      return -primary();
    }
    if (t.t === "op" && t.v === "+") {
      pos++;
      return primary();
    }
    let value: number;
    if (t.t === "op" && t.v === "(") {
      pos++;
      value = expr();
      if (!isOp(")")) throw new CalculatorError("En parentes stängs inte.");
      pos++;
    } else if (t.t === "num") {
      pos++;
      value = t.v;
    } else {
      throw new CalculatorError(`Oväntat "${t.v}".`);
    }
    while (isOp("%")) {
      pos++;
      value = value / 100;
    }
    return value;
  }
  function term(): number {
    let v = primary();
    while (isOp("*") || isOp("/")) {
      const op = (peek() as { v: string }).v;
      pos++;
      const r = primary();
      if (op === "/") {
        if (r === 0) throw new CalculatorError("Division med noll.");
        v = v / r;
      } else v = v * r;
    }
    return v;
  }
  function expr(): number {
    let v = term();
    while (isOp("+") || isOp("-")) {
      const op = (peek() as { v: string }).v;
      pos++;
      const r = term();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }
  if (toks.length === 0) throw new CalculatorError("Uttrycket är tomt.");
  const value = expr();
  if (pos !== toks.length) throw new CalculatorError("Uttrycket har tecken över på slutet.");
  if (!Number.isFinite(value)) throw new CalculatorError("Resultatet är inte ett tal.");
  return value;
}
