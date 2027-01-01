import { describe, expect, it, vi } from "vitest";
import {
  accountOwnsMedia,
  type MediaAccessDeps,
} from "./media-access";

const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-8888-7777-6666-555555555555";
const TEAMMATE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const STRANGER = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";

function deps(now = 1_000_000): MediaAccessDeps & {
  signObject: ReturnType<typeof vi.fn>;
} {
  return {
    accountIdForUser: async (userId) =>
      userId === TEAMMATE ? ACCOUNT : userId === STRANGER ? OTHER : null,
    signObject: vi.fn(async (bucket: string, path: string, ttl: number) =>
      `https://abc.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=t&ttl=${ttl}`,
    ),
    now: () => now,
  };
}

describe("accountOwnsMedia", () => {
  it("matches account folders against the caller's account", async () => {
    expect(await accountOwnsMedia({ kind: "account", id: ACCOUNT }, ACCOUNT, deps())).toBe(true);
    expect(await accountOwnsMedia({ kind: "account", id: OTHER }, ACCOUNT, deps())).toBe(false);
  });

  it("matches user folders through the owner's account", async () => {
    expect(await accountOwnsMedia({ kind: "user", id: TEAMMATE }, ACCOUNT, deps())).toBe(true);
    expect(await accountOwnsMedia({ kind: "user", id: STRANGER }, ACCOUNT, deps())).toBe(false);
    expect(
      await accountOwnsMedia({ kind: "user", id: "00000000-0000-0000-0000-000000000000" }, ACCOUNT, deps()),
    ).toBe(false);
  });
});

