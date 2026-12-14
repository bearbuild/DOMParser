// A CSSStyleDeclaration over an element's `style` attribute: enough to read and edit inline
// declarations (`el.style.fill = "red"`). It does not validate property names or values.

import { INTERNAL } from "./internals.ts";
import type { Element } from "./element.ts";

interface Declaration {
  name: string;
  value: string;
  important: boolean;
}

/** Splits `text` on `separator` outside of strings, parentheses and comments. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parse(text: string): Declaration[] {
  const out: Declaration[] = [];
  for (const part of splitTopLevel(text.replace(/\/\*[\s\S]*?\*\//g, ""), ";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    let name = part.slice(0, colon).trim();
    if (name === "") continue;
    if (!name.startsWith("--")) name = name.toLowerCase();
    let value = part.slice(colon + 1).trim();
    const important = /!\s*important$/i.test(value);
    if (important) value = value.replace(/!\s*important$/i, "").trim();
    if (value === "") continue;
    const existing = out.findIndex((d) => d.name === name);
    if (existing >= 0) out.splice(existing, 1);
    out.push({ name, value, important });
  }
  return out;
}

const serialize = (decls: Declaration[]) => decls.map((d) => `${d.name}: ${d.value}${d.important ? " !important" : ""};`).join(" ");

const toDashed = (prop: string) => (prop === "cssFloat" ? "float" : prop.startsWith("--") ? prop : prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));

const kOwner = Symbol("owner");

export class CSSStyleDeclaration {
  declare [kOwner]: Element;
  [property: string]: unknown;

  constructor(tok?: symbol, el?: Element) {
    if (tok !== INTERNAL) throw new TypeError("Illegal constructor");
    Object.defineProperty(this, kOwner, { value: el });
  }

  get cssText(): string {
    return serialize(parse(this[kOwner].getAttributeNS(null, "style") ?? ""));
  }

  set cssText(value: string) {
    this[kOwner].setAttributeNS(null, "style", serialize(parse(`${value}`)));
  }

  get length(): number {
    return parse(this[kOwner].getAttributeNS(null, "style") ?? "").length;
  }

  item(index: number): string {
    return parse(this[kOwner].getAttributeNS(null, "style") ?? "")[index >>> 0]?.name ?? "";
  }

  getPropertyValue(property: string): string {
    const name = normalize(`${property}`);
    return parse(this[kOwner].getAttributeNS(null, "style") ?? "").find((d) => d.name === name)?.value ?? "";
  }

  getPropertyPriority(property: string): string {
    const name = normalize(`${property}`);
    return parse(this[kOwner].getAttributeNS(null, "style") ?? "").find((d) => d.name === name)?.important ? "important" : "";
  }

  setProperty(property: string, value: string | null, priority = ""): void {
    const name = normalize(`${property}`);
    const text = value === null || value === undefined ? "" : `${value}`.trim();
    if (text === "") {
      this.removeProperty(name);
      return;
    }
    if (priority !== "" && `${priority}`.toLowerCase() !== "important") return;
    const decls = parse(this[kOwner].getAttributeNS(null, "style") ?? "");
    const existing = decls.find((d) => d.name === name);
    if (existing !== undefined) {
      existing.value = text;
      existing.important = priority !== "";
    } else {
      decls.push({ name, value: text, important: priority !== "" });
    }
    this[kOwner].setAttributeNS(null, "style", serialize(decls));
  }

  removeProperty(property: string): string {
    const name = normalize(`${property}`);
    const decls = parse(this[kOwner].getAttributeNS(null, "style") ?? "");
    const i = decls.findIndex((d) => d.name === name);
    if (i < 0) return "";
    const [removed] = decls.splice(i, 1);
    this[kOwner].setAttributeNS(null, "style", serialize(decls));
    return removed!.value;
  }

  toString(): string {
    return this.cssText;
  }
}
Object.defineProperty(CSSStyleDeclaration.prototype, Symbol.toStringTag, { value: "CSSStyleDeclaration", configurable: true });

const normalize = (name: string) => (name.startsWith("--") ? name : name.toLowerCase());

const styles = new WeakMap<Element, CSSStyleDeclaration>();

// Property access (`style.strokeWidth`, `style["stroke-width"]`) needs a proxy: the set of names is open.
export function styleOf(el: Element): CSSStyleDeclaration {
  let style = styles.get(el);
  if (style === undefined) {
    style = new Proxy(new CSSStyleDeclaration(INTERNAL, el), {
      get(target, prop, receiver) {
        if (typeof prop !== "string" || prop in target) return Reflect.get(target, prop, receiver);
        if (/^(0|[1-9]\d*)$/.test(prop)) return target.item(Number(prop)) || undefined;
        return target.getPropertyValue(toDashed(prop));
      },
      set(target, prop, value, receiver) {
        if (typeof prop !== "string" || prop in target) return Reflect.set(target, prop, value, receiver);
        target.setProperty(toDashed(prop), value === null ? "" : `${value}`);
        return true;
      },
      deleteProperty(target, prop) {
        if (typeof prop === "string") target.removeProperty(toDashed(prop));
        return true;
      },
    });
    styles.set(el, style);
  }
  return style;
}
