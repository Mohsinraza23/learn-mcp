// Splits a policy document into passages: one per numbered rule (19.13).
// A rule is the smallest piece that answers a question on its own and can be
// cited, so a search returns "discounts.md, line 6" rather than a whole page.
//
// The format, as in policies/<set>/*.md:
//   # <Title>                 the first line
//   Owner: ...                any other lines are kept in the file, not searched
//   1. <one rule, one line>   each numbered line is one passage
//
// `line` counts every line of the file, the title and blank lines included,
// so it is the line a person sees when they open the file.
//
// Imports nothing: the Worker (add_policy_document, prompt 6), the embed
// script and the tests share it.

export interface Passage {
  line: number;
  // The rule's text, without its number.
  content: string;
}

export interface SplitDocument {
  title: string;
  passages: Passage[];
}

// Limits, so one document can't fill a company's table or the model's input.
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 100;
export const MAX_RULE_CHARS = 2_000;

export class PolicyFormatError extends Error {}

const TITLE = /^#\s+(.+?)\s*$/;
const RULE = /^\s*(\d{1,3})\.\s+(.+?)\s*$/;

export function splitIntoPassages(text: string): SplitDocument {
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyFormatError(`The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`);
  }
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const title = TITLE.exec(lines[0] ?? "")?.[1];
  if (!title) throw new PolicyFormatError('The first line must be the title, written "# Title".');

  const passages: Passage[] = [];
  let expected = 1;
  lines.forEach((raw, i) => {
    const match = RULE.exec(raw);
    if (!match) return;
    const [, number, content = ""] = match;
    // Rules numbered 1, 2, 3 ... in order, so the number a person reads and
    // the rule we store can't drift apart.
    if (Number(number) !== expected) {
      throw new PolicyFormatError(`Line ${i + 1} is rule ${number}, but rule ${expected} was expected next.`);
    }
    if (content.length > MAX_RULE_CHARS) {
      throw new PolicyFormatError(`Rule ${number} (line ${i + 1}) is longer than ${MAX_RULE_CHARS} characters.`);
    }
    passages.push({ line: i + 1, content });
    expected += 1;
  });

  if (passages.length === 0) throw new PolicyFormatError('The document has no numbered rules ("1. ...").');
  if (passages.length > MAX_RULES) throw new PolicyFormatError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}.`);
  return { title, passages };
}

// The text that is embedded for a passage: the document's title, then the
// rule. "Returns: Opened items may be returned within 14 days ..." places the
// rule in its topic, which a bare rule like "Within 14 days only" lacks.
// Questions are embedded as they are. Whether the title helps is the question
// set's call (prompt 7), not ours.
export function textToEmbed(title: string, passage: Passage): string {
  return `${title}: ${passage.content}`;
}
