import { describe, expect, it } from "vitest";
import { jsonOut } from "../src/jsonOut";
import { shellPath, shellWord } from "../src/shellWord";
import { pasted } from "./support/pasted";

describe("shellWord", () => {
  it.each(["Crew", "g1crew", "group:Crew", "report.txt", "a/b-c_d@e%f+g,h=i"])("leaves a plain word %s as it is", (word) => {
    expect(shellWord(word, "<id>")).toBe(word);
  });

  it.each(["$5 lunch", "a`echo x`b", "=ls", "x!y", "*", "~", "report (2).txt", "$(id)", "two  spaces"])("%s pasted into sh, as the JSON answer prints it, is the same one word", (word) => {
    const printed = jsonOut(shellWord(word, "<id>")).slice(1, -1);
    expect(pasted(printed)).toEqual([word]);
  });

  it.each(["it's", "a'; echo ran; 'b", "a\\b", "a\"b", "tab\there"])("%s, which no quoting keeps one word as JSON prints it, is said as what stands for it", (word) => {
    expect(shellWord(word, "<id>")).toBe("<id>");
  });
});

describe("shellPath", () => {
  it.each([
    ["my-app", "my-app"], ["My App", "'My App'"], ["-myapp", "./-myapp"], ["--app", "./--app"], ["-my app", "'./-my app'"],
    ["=app", "'=app'"], ["=ls", "'=ls'"], ["~bob/app", "'~bob/app'"], ["~/app", "'~/app'"], ["a~b", "'a~b'"], ["/abs/-x", "/abs/-x"], ["", "''"],
  ])("offers %s as %s, which sh reads as that path", (path, word) => {
    expect(shellPath(path)).toBe(word);
    expect(pasted(jsonOut(word).slice(1, -1))).toEqual([path.startsWith("-") ? `./${path}` : path]);
  });

  it.each(["it's", "a\\b", "a\"b", "tab\there"])("offers no word for %s, as shellWord says what stands for it", (path) => {
    expect(shellPath(path)).toBeNull();
  });

  it("leaves shellWord's other words as they are: a leading - is no path there", () => {
    expect(shellWord("-myapp", "<id>")).toBe("-myapp");
    expect(shellWord("-my app", "<id>")).toBe("'-my app'");
  });
});
