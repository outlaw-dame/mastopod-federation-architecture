import { expect, it } from "vitest";
import { plainText } from "./AccountConsent.js";

it("reads a bio as its reader sees it: no tags, every entity decoded", () => {
  expect(plainText("<p>Dancer&nbsp;&amp; <b>coach</b></p><p>It&#8217;s me&hellip;</p>")).toBe("Dancer & coach It’s me&hellip;");
  expect(plainText("<br>")).toBeNull();
});
