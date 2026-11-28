import assert from "node:assert/strict";
import test from "node:test";
import { buildSolvePrompt, extractFirstCodeBlock, solutionFileName } from "../src/lib/prompt.mjs";

test("buildSolvePrompt 含题面与模板", () => {
  const p = buildSolvePrompt({
    title: "两数之和",
    titleSlug: "two-sum",
    difficulty: "EASY",
    contentMd: "给定一个整数数组",
    langSlug: "python3",
    template: "class Solution:\n    pass",
    sampleTestCase: "[2,7]\n9",
  });
  assert.match(p, /两数之和/);
  assert.match(p, /Python3/);
  assert.match(p, /给定一个整数数组/);
  assert.match(p, /class Solution/);
  assert.match(p, /不要提交到力扣/);
});

test("extractFirstCodeBlock / solutionFileName", () => {
  assert.equal(extractFirstCodeBlock("前置\n```py\nprint(1)\n```\n后"), "print(1)");
  assert.equal(solutionFileName("two-sum", "python3"), "two-sum.py");
  assert.equal(solutionFileName("two-sum", "golang"), "two-sum.go");
});
