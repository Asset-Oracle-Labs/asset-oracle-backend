import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fitText, questionLines, textWidth, wrapText } from "./postCards.js";

test("card text is measured from the bundled fonts and wrapped to fit", () => {
  assert.ok(textWidth("WWW", "Bold", 40) > textWidth("iii", "Bold", 40));
  const lines = wrapText("Will Bitcoin close above $100,000 on Monday after the big jobs report?", "ExtraBold", 54, 600);
  assert.ok(lines.length > 1);
  for (const line of lines) assert.ok(textWidth(line, "ExtraBold", 54) <= 600 || !line.includes(" "));
  assert.ok(fitText("A very long name that will not fit in the space", "Bold", 30, 200).endsWith("…"));
});

test("a long question gets a smaller size and at most three lines", () => {
  const short = questionLines("Will Arsenal win?");
  const long = questionLines("Will the Central Bank of Nigeria raise its monetary policy rate by at least fifty basis points at the meeting that ends on Tuesday next week?");
  assert.ok(long.size < short.size);
  assert.ok(long.lines.length <= 3);
});
