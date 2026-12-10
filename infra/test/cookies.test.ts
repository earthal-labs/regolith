import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as cookiesModule from "../lambda/api/cookies.mjs";

const signedCookies = cookiesModule.signedCookies as unknown as (o: {
  itemIds: string[];
  host: string;
  keyPairId: string;
  privateKey: string;
  now?: Date;
  lifetime?: number;
}) => string[];

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const fromCloudfront = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "=").replace(/~/g, "/"), "base64");
const parse = (c: string) => {
  const [pair, ...attrs] = c.split("; ");
  const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
  return { name, value, attrs };
};

describe("signed cookies", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const cookies = signedCookies({ itemIds: ["parks", "zoning/2025"], host: "d123.cloudfront.net", keyPairId: "K2ABC", privateKey: pem, now });

  it("gives each dataset its own cookie set, scoped to that dataset's path only", () => {
    expect(cookies).toHaveLength(6);
    const paths = cookies.map((c) => parse(c).attrs.find((a) => a.startsWith("Path="))).filter((p, i, all) => all.indexOf(p) === i);
    expect(paths).toEqual(["Path=/restricted/parks/", "Path=/restricted/zoning/2025/"]);
    const policy = JSON.parse(fromCloudfront(parse(cookies[0]!).value).toString());
    expect(policy.Statement[0].Resource).toBe("https://d123.cloudfront.net/restricted/parks/*");
    expect(policy.Statement[0].Condition.DateLessThan["AWS:EpochTime"]).toBe(now.getTime() / 1000 + 15 * 60);
  });

  it("signs the exact policy CloudFront will check, with the stack's key", () => {
    const policy = fromCloudfront(parse(cookies[0]!).value);
    const signature = fromCloudfront(parse(cookies[1]!).value);
    expect(createVerify("RSA-SHA1").update(policy).verify(publicKey, signature)).toBe(true);
    expect(parse(cookies[2]!)).toMatchObject({ name: "CloudFront-Key-Pair-Id", value: "K2ABC" });
  });

  it("keeps cookies away from scripts and other sites", () => {
    for (const c of cookies) expect(parse(c).attrs).toEqual(expect.arrayContaining(["Secure", "HttpOnly", "SameSite=Strict", "Max-Age=900"]));
  });

  it("issues nothing when the person may see no restricted dataset", () => {
    expect(signedCookies({ itemIds: [], host: "h", keyPairId: "K", privateKey: pem })).toEqual([]);
  });
});
