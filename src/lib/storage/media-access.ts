import { supabaseAdmin } from "@/lib/flows/admin-client";
import {
  mediaOwnerMatchesAccount,
  resolveMediaOwnerAccount,
  type MediaBucket,
  type MediaOwner,
} from "./media-ref";

export const UI_MEDIA_URL_TTL_SECONDS = 15 * 60;

export interface MediaAccessDeps {
  accountIdForUser(userId: string): Promise<string | null>;
  signObject(bucket: MediaBucket, path: string, ttlSeconds: number): Promise<string | null>;
  now(): number;
}

export class MediaAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaAccessError";
  }
}

export const adminMediaAccessDeps: MediaAccessDeps = {
  async accountIdForUser(userId) {
    const { data, error } = await supabaseAdmin()
      .from("profiles")
      .select("account_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data?.account_id) return null;
    return data.account_id as string;
  },
  async signObject(bucket, path, ttlSeconds) {
    const { data, error } = await supabaseAdmin()
      .storage.from(bucket)
      .createSignedUrl(path, ttlSeconds);
    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  },
  now: () => Date.now(),
};

export async function accountOwnsMedia(
  owner: MediaOwner,
  accountId: string,
  deps: Pick<MediaAccessDeps, "accountIdForUser"> = adminMediaAccessDeps,
): Promise<boolean> {
  const ownerAccount = await resolveMediaOwnerAccount(owner, deps.accountIdForUser);
  return mediaOwnerMatchesAccount(ownerAccount, accountId);
}

