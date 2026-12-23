// The kind of a symbol, told from what its grammar calls the piece of syntax.
import { expect, test } from "bun:test";
import { SYMBOL_MARKS, symbolKind } from "../ui/src/lib/symbolkind";

test("the usual names of TypeScript, Rust, Python, Go and Markdown are told apart", () => {
  const cases: Record<string, string> = {
    function_declaration: "function", arrow_function: "function", function_item: "function", function_definition: "function", func_literal: "function",
    method_definition: "method", method_declaration: "method",
    class_declaration: "class", struct_item: "class", impl_item: "class", class_definition: "class",
    interface_declaration: "interface", trait_item: "interface",
    enum_declaration: "enum", enum_item: "enum",
    type_alias_declaration: "type", type_item: "type", type_spec: "type",
    const_item: "constant", const_declaration: "constant",
    lexical_declaration: "variable", variable_declarator: "variable", static_item: "variable", assignment: "variable",
    mod_item: "module", namespace_definition: "module", internal_module: "module",
    public_field_definition: "property", pair: "property",
    atx_heading: "heading", setext_heading: "heading", section: "heading",
    something_else: "other",
  };
  for (const [node, kind] of Object.entries(cases)) expect(`${node}: ${symbolKind(node)}`).toBe(`${node}: ${kind}`);
});

test("every kind has a letter, a word and a syntax name to take its colour from", () => {
  for (const mark of Object.values(SYMBOL_MARKS)) {
    expect(mark.letter.length).toBe(1);
    expect(mark.word.length).toBeGreaterThan(2);
    expect(mark.syntax).toMatch(/^[a-z]+$/);
  }
});
