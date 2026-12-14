// XPath: `XPathEvaluator`, `XPathExpression` and `XPathResult`, per the DOM Standard.
//
// The native side parses and evaluates. Namespace prefixes are resolved here, because a
// resolver is user code: the native parser lists the distinct prefixes an expression uses, the
// resolver is asked for each, and evaluation takes the namespaces in the same order. A
// compiled expression is its source text plus those namespaces (the native side caches the
// parse by source text).

import { DOCTYPE, type DocState, FRAGMENT, INTERNAL, N, domError, kId, kState, kindOf, needArgs, wrap } from "./internals.ts";
import { type Node, assertNode } from "./node.ts";
import { factories } from "./document.ts";

const TYPES = {
  ANY_TYPE: 0,
  NUMBER_TYPE: 1,
  STRING_TYPE: 2,
  BOOLEAN_TYPE: 3,
  UNORDERED_NODE_ITERATOR_TYPE: 4,
  ORDERED_NODE_ITERATOR_TYPE: 5,
  UNORDERED_NODE_SNAPSHOT_TYPE: 6,
  ORDERED_NODE_SNAPSHOT_TYPE: 7,
  ANY_UNORDERED_NODE_TYPE: 8,
  FIRST_ORDERED_NODE_TYPE: 9,
};

const kResult = Symbol("domparser.xpathResult");
const kExpression = Symbol("domparser.xpathExpression");

interface ResultData {
  type: number;
  value: number | string | boolean | Uint32Array;
  state: DocState;
  /** The document's mutation counter when the result was made: an iterator dies when it moves. */
  version: number;
  next: number;
}

function typeName(type: number): string {
  return Object.entries(TYPES).find(([, value]) => value === type)?.[0] ?? `${type}`;
}

/** The node ids of a result whose type is one of `types`. */
function nodeIds(data: ResultData, what: string, ...types: number[]): Uint32Array {
  if (!types.includes(data.type) || !(data.value instanceof Uint32Array)) {
    throw new TypeError(`XPathResult.${what}: the result type is ${typeName(data.type)}.`);
  }
  return data.value;
}

function isIterator(data: ResultData): boolean {
  return data.type === TYPES.UNORDERED_NODE_ITERATOR_TYPE || data.type === TYPES.ORDERED_NODE_ITERATOR_TYPE;
}

export class XPathResult {
  static readonly ANY_TYPE = 0;
  static readonly NUMBER_TYPE = 1;
  static readonly STRING_TYPE = 2;
  static readonly BOOLEAN_TYPE = 3;
  static readonly UNORDERED_NODE_ITERATOR_TYPE = 4;
  static readonly ORDERED_NODE_ITERATOR_TYPE = 5;
  static readonly UNORDERED_NODE_SNAPSHOT_TYPE = 6;
  static readonly ORDERED_NODE_SNAPSHOT_TYPE = 7;
  static readonly ANY_UNORDERED_NODE_TYPE = 8;
  static readonly FIRST_ORDERED_NODE_TYPE = 9;

  declare [kResult]: ResultData;

  constructor(tok?: symbol, data?: ResultData) {
    if (tok !== INTERNAL || data === undefined) throw new TypeError("Illegal constructor");
    this[kResult] = data;
  }

  get resultType(): number {
    return this[kResult].type;
  }

  get numberValue(): number {
    const { type, value } = this[kResult];
    if (type !== TYPES.NUMBER_TYPE || typeof value !== "number") throw new TypeError(`XPathResult.numberValue: the result type is ${typeName(type)}.`);
    return value;
  }

  get stringValue(): string {
    const { type, value } = this[kResult];
    if (type !== TYPES.STRING_TYPE || typeof value !== "string") throw new TypeError(`XPathResult.stringValue: the result type is ${typeName(type)}.`);
    return value;
  }

  get booleanValue(): boolean {
    const { type, value } = this[kResult];
    if (type !== TYPES.BOOLEAN_TYPE || typeof value !== "boolean") throw new TypeError(`XPathResult.booleanValue: the result type is ${typeName(type)}.`);
    return value;
  }

  get singleNodeValue(): Node | null {
    const data = this[kResult];
    const ids = nodeIds(data, "singleNodeValue", TYPES.ANY_UNORDERED_NODE_TYPE, TYPES.FIRST_ORDERED_NODE_TYPE);
    return wrap(data.state, ids[0] ?? 0);
  }

  get invalidIteratorState(): boolean {
    const data = this[kResult];
    return isIterator(data) && data.state.version !== data.version;
  }

  get snapshotLength(): number {
    return nodeIds(this[kResult], "snapshotLength", TYPES.UNORDERED_NODE_SNAPSHOT_TYPE, TYPES.ORDERED_NODE_SNAPSHOT_TYPE).length;
  }

  iterateNext(): Node | null {
    const data = this[kResult];
    const ids = nodeIds(data, "iterateNext", TYPES.UNORDERED_NODE_ITERATOR_TYPE, TYPES.ORDERED_NODE_ITERATOR_TYPE);
    if (data.state.version !== data.version) throw domError("InvalidStateError", "The document has mutated since the result was returned.");
    if (data.next >= ids.length) return null;
    return wrap(data.state, ids[data.next++]!);
  }

  snapshotItem(index: number): Node | null {
    needArgs(arguments.length, 1, "XPathResult.snapshotItem");
    const data = this[kResult];
    const ids = nodeIds(data, "snapshotItem", TYPES.UNORDERED_NODE_SNAPSHOT_TYPE, TYPES.ORDERED_NODE_SNAPSHOT_TYPE);
    return wrap(data.state, ids[index >>> 0] ?? 0);
  }
}

for (const [name, value] of Object.entries(TYPES)) {
  Object.defineProperty(XPathResult, name, { value, enumerable: true, writable: false, configurable: false });
  Object.defineProperty(XPathResult.prototype, name, { value, enumerable: true, writable: false, configurable: false });
}

/** Tells the global object about an exception a resolver threw, as a browser reports one. */
function report(error: unknown): void {
  const dispatch: unknown = Reflect.get(globalThis, "dispatchEvent");
  if (typeof ErrorEvent !== "function" || typeof dispatch !== "function") return;
  Reflect.apply(dispatch, globalThis, [
    new ErrorEvent("error", { error, message: error instanceof Error ? error.message : "Uncaught exception in XPathNSResolver", cancelable: true }),
  ]);
}

/** Calls the `XPathNSResolver` callback interface: a function, or an object with `lookupNamespaceURI`. */
function lookupNamespace(resolver: object | null, prefix: string): string | null {
  if (resolver === null) return null;
  const method: unknown = typeof resolver === "function" ? resolver : Reflect.get(resolver, "lookupNamespaceURI");
  if (typeof method !== "function") throw new TypeError("The XPathNSResolver has no lookupNamespaceURI method.");
  const uri: unknown = Reflect.apply(method, typeof resolver === "function" ? undefined : resolver, [prefix]);
  return uri === null || uri === undefined ? null : `${uri}`;
}

/** Checks the expression and resolves the namespace of each prefix it uses. */
function compile(expression: string, resolver: unknown): string[] {
  if (resolver !== null && resolver !== undefined && typeof resolver !== "object" && typeof resolver !== "function") {
    throw new TypeError("The XPathNSResolver is not an object.");
  }
  const prefixes = N.xpathPrefixes(expression);
  if (typeof prefixes === "string") throw domError("SyntaxError", `'${expression}' is not a valid XPath expression: ${prefixes}.`);
  return prefixes.map((prefix) => {
    let uri: string | null = null;
    let thrown = "";
    try {
      uri = lookupNamespace(resolver ?? null, prefix);
    } catch (error) {
      report(error);
      thrown = ` (the resolver threw: ${error instanceof Error ? error.message : "a non-error value"})`;
    }
    if (uri === null) throw domError("NamespaceError", `The namespace prefix '${prefix}' of '${expression}' could not be resolved${thrown}.`);
    return uri;
  });
}

function evaluate(expression: string, namespaces: string[], contextNode: unknown, type: unknown, result: unknown): XPathResult {
  assertNode(contextNode);
  // WebIDL unsigned short.
  const wanted = (Number(type) >>> 0) & 0xffff;
  if (wanted > TYPES.FIRST_ORDERED_NODE_TYPE) throw domError("NotSupportedError", `${wanted} is not an XPathResult type.`);
  const state = contextNode[kState];
  const id = contextNode[kId];
  const kind = kindOf(state, id);
  if (kind === DOCTYPE || kind === FRAGMENT) throw domError("NotSupportedError", `A ${contextNode.nodeName} node cannot be an XPath context node.`);
  // The native call takes 0 to 3 as they are, 4 for a whole node-set and 5 for its first node.
  const want = wanted <= TYPES.BOOLEAN_TYPE ? wanted : wanted >= TYPES.ANY_UNORDERED_NODE_TYPE ? 5 : 4;
  const value = N.xpathEvaluate(state.idx, id, expression, namespaces, want);
  if (value === null) throw new TypeError(`'${expression}' does not evaluate to a node-set, so the result cannot be of type ${typeName(wanted)}.`);
  const natural =
    typeof value === "number"
      ? TYPES.NUMBER_TYPE
      : typeof value === "string"
        ? TYPES.STRING_TYPE
        : typeof value === "boolean"
          ? TYPES.BOOLEAN_TYPE
          : TYPES.UNORDERED_NODE_ITERATOR_TYPE;
  const data: ResultData = { type: wanted === TYPES.ANY_TYPE ? natural : wanted, value, state, version: state.version, next: 0 };
  if (result instanceof XPathResult) {
    result[kResult] = data;
    return result;
  }
  return new XPathResult(INTERNAL, data);
}

export class XPathExpression {
  declare [kExpression]: { expression: string; namespaces: string[] };

  constructor(tok?: symbol, expression?: string, namespaces?: string[]) {
    if (tok !== INTERNAL || expression === undefined || namespaces === undefined) throw new TypeError("Illegal constructor");
    this[kExpression] = { expression, namespaces };
  }

  evaluate(contextNode: Node, type = 0, result: unknown = null): XPathResult {
    needArgs(arguments.length, 1, "XPathExpression.evaluate");
    const { expression, namespaces } = this[kExpression];
    return evaluate(expression, namespaces, contextNode, type, result);
  }
}

function createExpression(expression: string, resolver: unknown): XPathExpression {
  return new XPathExpression(INTERNAL, expression, compile(expression, resolver));
}

export class XPathEvaluator {
  createExpression(expression: string, resolver: unknown = null): XPathExpression {
    needArgs(arguments.length, 1, "XPathEvaluator.createExpression");
    return createExpression(`${expression}`, resolver);
  }

  createNSResolver(nodeResolver: Node): Node {
    needArgs(arguments.length, 1, "XPathEvaluator.createNSResolver");
    return nodeResolver;
  }

  evaluate(expression: string, contextNode: Node, resolver: unknown = null, type = 0, result: unknown = null): XPathResult {
    needArgs(arguments.length, 2, "XPathEvaluator.evaluate");
    const source = `${expression}`;
    return evaluate(source, compile(source, resolver), contextNode, type, result);
  }
}

for (const C of [XPathResult, XPathExpression, XPathEvaluator]) {
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: C.name, configurable: true });
}

factories.evaluate = (expression, contextNode, resolver, type, result) => evaluate(expression, compile(expression, resolver), contextNode, type, result);
factories.createExpression = createExpression;
