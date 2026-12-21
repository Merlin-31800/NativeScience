import { expect, it, vi } from "vitest";
import { diffLines } from "../src/shared/remoteGit";
import { syntaxForRows } from "../apps/mobile/src/mobileSyntax";

it("preserves tabs, empty lines, Unicode and multiline syntax across both palettes", async () => {
  const source = [
    'const title = "你好 🌟";',
    "\t/* 第一行",
    "",
    "第二行 */",
    "",
  ];
  const result = await syntaxForRows("src/app.ts", source);
  expect(
    result?.lines.map((line) => line?.map((part) => part.text).join("")),
  ).toEqual(source);
  expect(result?.lines[0]).toContainEqual({ text: "const", style: "keyword" });
  expect(result?.lines[0]).toContainEqual({
    text: '"你好 🌟"',
    style: "string",
  });
  expect(result?.lines[3]).toEqual([{ text: "第二行 */", style: "comment" }]);
  expect(result?.light.keyword).toBe("#cf222e");
  expect(result?.dark.keyword).toBe("#ff7b72");
  expect(result?.dark.string).not.toBe(result?.light.string);
});

it("parses old and new sides independently, never treating metadata or prior hunks as source", async () => {
  const rows = diffLines(
    [
      "--- a/file.ts",
      "+++ b/file.ts",
      "@@ -1,3 +1,3 @@",
      "-/* old",
      "-end */",
      "+const value = 1;",
      "+/* open",
      " context",
      "@@ -50 +50 @@",
      "-let before = 2;",
      "+let after = 3;",
      "\\ No newline at end of file",
    ].join("\n"),
  );
  const before = structuredClone(rows);
  const result = await syntaxForRows("file.ts", rows);
  expect(rows).toEqual(before);
  rows.forEach((row, index) => {
    const tokens = result?.lines[index];
    if (row.type === "meta" || row.type === "hunk")
      expect(tokens).toBeUndefined();
    else expect(tokens?.map((token) => token.text).join("")).toEqual(row.text);
  });
  expect(result?.lines[4]?.[0].style).toBe("comment");
  expect(result?.lines[5]?.[0].style).toBe("keyword");
  expect(result?.lines[7]?.[0].style).toBe("comment");
  expect(result?.lines[9]?.[0].style).toBe("keyword");
  expect(result?.lines[10]?.[0].style).toBe("keyword");
});

it("leaves unknown, excessively long or dense content as plain source", async () => {
  expect(await syntaxForRows("a.txt", ["const name = 42;"])).toBeNull();
  expect(await syntaxForRows("a.ts", ["a".repeat(4097)])).toBeNull();
  expect(await syntaxForRows("a.ts", Array(5001).fill("a"))).toBeNull();
  expect(
    await syntaxForRows("a.ts", Array(256).fill("a".repeat(540))),
  ).toBeNull();
  expect(
    await syntaxForRows("a.ts", Array(1600).fill("const n = 42;")),
  ).toBeNull();
  const dense = await syntaxForRows("a.ts", [
    "1+".repeat(130),
    "const n = 42;",
  ]);
  expect(dense?.lines[0]).toBeUndefined();
  expect(dense?.lines[1]?.[0].style).toBe("keyword");
});

it("never publishes an abandoned highlight job when a new file replaces it", async () => {
  const controller = new AbortController();
  const abandoned = syntaxForRows("a.ts", ["const x = 42;"], controller.signal);
  controller.abort();
  await expect(abandoned).resolves.toBeNull();
  await expect(
    syntaxForRows("b.py", ["def now():"], controller.signal),
  ).resolves.toBeNull();
  const current = await syntaxForRows("b.py", ["def now():"]);
  expect(current?.lines[0]?.[0].style).toBe("keyword");
});

it("falls back to plain source if the syntax engine rejects a file", async () => {
  const failure = vi.fn().mockRejectedValueOnce(new Error("parse failure"));
  const dependency =
    "../apps/mobile/node_modules/@getpaseo/highlight/dist/index.js";
  vi.doMock(dependency, () => ({
    isLanguageSupported: () => true,
    highlightCodeWithBudget: failure,
    darkHighlightColors: {},
    lightHighlightColors: {},
  }));
  try {
    await expect(
      syntaxForRows("sample.ts", ["const x = 1;"]),
    ).resolves.toBeNull();
    expect(failure).toHaveBeenCalledOnce();
  } finally {
    vi.doUnmock(dependency);
  }
});
