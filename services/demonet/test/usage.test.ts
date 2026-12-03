import { describe, expect, test } from "vitest";
import { clientKind } from "../src/server.ts";

describe("usage: who created a demo wallet", () => {
  test("a person's browser counts as a visitor", () => {
    expect(clientKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe("browser");
  });
  test("our own test runs are not counted as visitors", () => {
    expect(clientKind("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/157.0 Safari/537.36")).toBe("automated");
    expect(clientKind("node")).toBe("automated");
    expect(clientKind("undici")).toBe("automated");
    expect(clientKind("curl/8.7.1")).toBe("automated");
    expect(clientKind(undefined)).toBe("automated");
  });
});
