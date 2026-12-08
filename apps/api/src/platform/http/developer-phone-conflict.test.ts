import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerErrorHandling } from "./errors.js";

it.each([
  ["23505", "developer_phone_claim_pkey", 409],
  ["23505", "another_unique_key", 500],
  ["23503", "developer_phone_claim_pkey", 500],
] as const)(
  "phone registry error %s / %s => %i without disclosing identities",
  async (code, constraint, expected) => {
    const app = Fastify();
    registerErrorHandling(app);
    app.get("/", () => {
      throw Object.assign(new Error("secret detail: 13800000000"), {
        code,
        constraint,
      });
    });
    try {
      const res = await app.inject("/");
      expect(res.statusCode).toBe(expected);
      expect(res.body).not.toMatch(
        /13800000000|developer_phone_claim|secret detail/,
      );
      if (expected === 409) expect(res.json().code).toBe("STATE_CONFLICT");
    } finally {
      await app.close();
    }
  },
);
