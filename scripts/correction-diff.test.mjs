import assert from "node:assert/strict";
import { test } from "node:test";
import { require } from "./test-loader.mjs";

const { correctionDiff } = require("../client/correction-diff.ts");
const plain = text => ({ text, changed: false });
const changed = text => ({ text, changed: true });

test("mixed Korean and English corrections leave shared particles and whitespace plain", () => {
  assert.deepEqual(correctionDiff("  파세오로\nAPI를 확인해줘\t", "  Paseo로\nAPI를 확인해 줘\t"), {
    before: [plain("  "), changed("파세오"), plain("로\nAPI를 확인해줘\t")],
    after: [plain("  "), changed("Paseo"), plain("로\nAPI를 확인해"), changed(" "), plain("줘\t")],
  });
});

test("only the affected side marks a deletion or insertion", () => {
  assert.deepEqual(correctionDiff("A  B", "A B"), {
    before: [plain("A "), changed(" "), plain("B")], after: [plain("A B")],
  });
  assert.deepEqual(correctionDiff("", "추가"), { before: [], after: [changed("추가")] });
  assert.deepEqual(correctionDiff("같음", "같음"), { before: [plain("같음")], after: [plain("같음")] });
});

test("combining marks and non-BMP characters stay with their graphemes", () => {
  assert.deepEqual(correctionDiff("e\u0301 𠮷", "e\u0300 𠮶"), {
    before: [changed("e\u0301"), plain(" "), changed("𠮷")],
    after: [changed("e\u0300"), plain(" "), changed("𠮶")],
  });
});

test("long drafts retain distant matching runs and bound wholesale replacements", () => {
  const middle = "중간 ".repeat(2000);
  assert.deepEqual(correctionDiff(`a${middle}b`, `x${middle}y`), {
    before: [changed("a"), plain(middle), changed("b")],
    after: [changed("x"), plain(middle), changed("y")],
  });
  const oldText = "가".repeat(7998), newText = "나".repeat(11998);
  assert.deepEqual(correctionDiff(`(${oldText})`, `(${newText})`), {
    before: [plain("("), changed(oldText), plain(")")],
    after: [plain("("), changed(newText), plain(")")],
  });
});
