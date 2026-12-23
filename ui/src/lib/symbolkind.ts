// What kind of thing a symbol in an outline is, worked out from the name its grammar gives the
// piece of syntax ("function_declaration", "struct_item", "atx_heading"). The outline draws a
// letter in the colour the theme gives that kind of name, so a list of symbols can be scanned.

export type SymbolKind = "function" | "method" | "class" | "interface" | "enum" | "type" | "constant" | "variable" | "property" | "module" | "heading" | "other";

/** The letter shown for a kind, and the theme's syntax name whose colour it takes. */
export const SYMBOL_MARKS: Record<SymbolKind, { letter: string; word: string; syntax: string }> = {
  function: { letter: "ƒ", word: "Function", syntax: "function" },
  method: { letter: "ƒ", word: "Method", syntax: "function" },
  class: { letter: "C", word: "Class", syntax: "type" },
  interface: { letter: "I", word: "Interface", syntax: "type" },
  enum: { letter: "E", word: "Enum", syntax: "type" },
  type: { letter: "T", word: "Type", syntax: "type" },
  constant: { letter: "K", word: "Constant", syntax: "constant" },
  variable: { letter: "V", word: "Variable", syntax: "variable" },
  property: { letter: "P", word: "Property", syntax: "property" },
  module: { letter: "M", word: "Module", syntax: "keyword" },
  heading: { letter: "#", word: "Heading", syntax: "title" },
  other: { letter: "•", word: "Symbol", syntax: "punctuation" },
};

// The first rule that fits wins, so the narrower names stand before the wider ones
// ("method_definition" before "function", "enum_item" before "item").
const RULES: [RegExp, SymbolKind][] = [
  [/heading|section|title/, "heading"],
  [/method|constructor|getter|setter/, "method"],
  [/interface|trait|protocol/, "interface"],
  [/enum/, "enum"],
  [/class|struct|impl|union|object_(declaration|definition)|record/, "class"],
  [/type_alias|typedef|type_(item|declaration|definition|spec)|alias/, "type"],
  [/module|namespace|package|mod_item/, "module"],
  [/function|arrow|closure|lambda|macro|procedure|subroutine|func/, "function"],
  [/const/, "constant"],
  [/field|property|pair|key|attribute|member/, "property"],
  [/variable|lexical|let|static|assignment|declarator|binding/, "variable"],
];

/** The kind of a symbol whose syntax node has this name. Anything unknown is "other". */
export function symbolKind(nodeType: string): SymbolKind {
  const name = nodeType.toLowerCase();
  for (const [pattern, kind] of RULES) if (pattern.test(name)) return kind;
  return "other";
}
