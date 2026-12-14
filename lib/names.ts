// Name validation from the DOM Standard (https://dom.spec.whatwg.org/#namespaces).

import { NS_XML, NS_XMLNS, domError } from "./internals.ts";

const ATTR_INVALID = /[\t\n\f\r \0/=>]/;
const ELEMENT_ALPHA_INVALID = /[\t\n\f\r \0/>]/;
const ELEMENT_OTHER = /^[:_\u0080-\u{10FFFF}][A-Za-z0-9\-.:_\u0080-\u{10FFFF}]*$/u;
const PREFIX_INVALID = /[\t\n\f\r \0/>]/;
const DOCTYPE_INVALID = /[\t\n\f\r \0>]/;

export function isValidAttributeLocalName(name: string): boolean {
  return name.length > 0 && !ATTR_INVALID.test(name);
}

export function isValidElementLocalName(name: string): boolean {
  if (name.length === 0) return false;
  const c = name.charCodeAt(0);
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) return !ELEMENT_ALPHA_INVALID.test(name);
  return ELEMENT_OTHER.test(name);
}

export function isValidDoctypeName(name: string): boolean {
  return !DOCTYPE_INVALID.test(name);
}

const invalid = (what: string, name: string) => domError("InvalidCharacterError", `"${name}" is not a valid ${what}.`);

export function assertAttributeLocalName(name: string): void {
  if (!isValidAttributeLocalName(name)) throw invalid("attribute name", name);
}

export function assertElementLocalName(name: string): void {
  if (!isValidElementLocalName(name)) throw invalid("element name", name);
}

/** "Validate and extract" a namespace and qualified name. */
export function validateAndExtract(
  namespace: string | null | undefined,
  qualifiedName: string,
  context: "element" | "attribute",
): [ns: string | null, prefix: string | null, local: string] {
  const ns = namespace === null || namespace === undefined || namespace === "" ? null : `${namespace}`;
  let prefix: string | null = null;
  let local = qualifiedName;
  const colon = qualifiedName.indexOf(":");
  if (colon >= 0) {
    prefix = qualifiedName.slice(0, colon);
    local = qualifiedName.slice(colon + 1);
    if (prefix.length === 0 || PREFIX_INVALID.test(prefix)) throw invalid("namespace prefix", prefix);
  }
  if (context === "attribute") assertAttributeLocalName(local);
  else assertElementLocalName(local);
  if (prefix !== null && ns === null) throw domError("NamespaceError", "A prefix requires a namespace.");
  if (prefix === "xml" && ns !== NS_XML) throw domError("NamespaceError", 'The "xml" prefix requires the XML namespace.');
  if ((qualifiedName === "xmlns" || prefix === "xmlns") && ns !== NS_XMLNS) throw domError("NamespaceError", '"xmlns" requires the XMLNS namespace.');
  if (ns === NS_XMLNS && qualifiedName !== "xmlns" && prefix !== "xmlns") throw domError("NamespaceError", 'The XMLNS namespace requires "xmlns".');
  return [ns, prefix, local];
}
