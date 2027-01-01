import { supabaseAdmin } from "@/lib/flows/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  parseMediaUrl,
  type MediaBucket,
  type MediaObjectRef,
  type MediaOwner,
} from "./media-ref";

const t = getT("LibErrors");

export const UI_MEDIA_URL_TTL_SECONDS = 15 * 60;
export const META_MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;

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
  const wanted = accountId.toLowerCase();
  if (owner.kind === "account") return owner.id === wanted;
  const ownerAccount = await deps.accountIdForUser(owner.id);
  return !!ownerAccount && ownerAccount.toLowerCase() === wanted;
}

const SIGNED_CACHE_LIMIT = 500;
const signedForMeta = new Map<string, { url: string; expiresAt: number }>();

export function __resetSignedMediaCache(): void {
  signedForMeta.clear();
}

export async function resolveMetaMediaLink(
  link: string,
  accountId: string,
  deps: MediaAccessDeps = adminMediaAccessDeps,
): Promise<string> {
  const ref = parseMediaUrl(link);
  if (!ref) return link;
  if (!(await accountOwnsMedia(ref.owner, accountId, deps))) {
    throw new MediaAccessError(t("media.foreignObject"));
  }
  const key = `${ref.bucket}/${ref.path}`;
  const now = deps.now();
  const cached = signedForMeta.get(key);
  if (cached && cached.expiresAt - now > (META_MEDIA_URL_TTL_SECONDS * 1000) / 2) {
    return cached.url;
  }
  const signed = await deps.signObject(ref.bucket, ref.path, META_MEDIA_URL_TTL_SECONDS);
  if (!signed) throw new MediaAccessError(t("media.signFailed"));
  signedForMeta.delete(key);
  signedForMeta.set(key, { url: signed, expiresAt: now + META_MEDIA_URL_TTL_SECONDS * 1000 });
  while (signedForMeta.size > SIGNED_CACHE_LIMIT) {
    signedForMeta.delete(signedForMeta.keys().next().value!);
  }
  return signed;
}

/** Downloaded bytes of a stored `chat-media` object (Baileys outbound media). */
export interface StoredMediaObject {
  bucket: MediaBucket;
  path: string;
  buffer: Buffer;
  contentType: string | null;
}

export interface StoredMediaAccessDeps
  extends Pick<MediaAccessDeps, "accountIdForUser"> {
  downloadObject?(
    bucket: MediaBucket,
    path: string,
  ): Promise<{ data: Buffer | Uint8Array; contentType?: string | null } | null>;
}

export const adminStoredMediaDeps: Required<
  Pick<StoredMediaAccessDeps, "accountIdForUser" | "downloadObject">
> = {
  accountIdForUser: adminMediaAccessDeps.accountIdForUser,
  async downloadObject(bucket, path) {
    const { data, error } = await supabaseAdmin()
      .storage.from(bucket)
      .download(path);
    if (error || !data) return null;
    const buffer = Buffer.from(await data.arrayBuffer());
    return { data: buffer, contentType: data.type ?? null };
  },
};

/**
 * Validate that a stored media link (`/api/media/<bucket>/account-…/…`
 * or a legacy public storage URL) belongs to `accountId` and return its
 * bucket + path. Returns null for links that are not stored media (e.g.
 * an external `https://` URL), and throws `MediaAccessError` when the
 * object belongs to another account.
 *
 * Meta sends still use `resolveMetaMediaLink` (short-lived signed URL);
 * this is the WhatsApp Web path, where the worker hands the bytes
 * straight to Baileys.
 */
export async function resolveStoredMediaRef(
  link: string,
  accountId: string,
  deps: Pick<MediaAccessDeps, "accountIdForUser"> = adminMediaAccessDeps,
): Promise<MediaObjectRef | null> {
  const ref = parseMediaUrl(link);
  if (!ref) return null;
  if (!(await accountOwnsMedia(ref.owner, accountId, deps))) {
    throw new MediaAccessError(t("media.foreignObject"));
  }
  return ref;
}

/**
 * Download the bytes of a stored media link for an outbound Baileys
 * send. Returns null when `link` is not a stored object (the caller can
 * pass the external URL through); throws `MediaAccessError` for another
 * account's object or a failed download.
 */
export async function downloadStoredMedia(
  link: string,
  accountId: string,
  deps: StoredMediaAccessDeps = adminStoredMediaDeps,
): Promise<StoredMediaObject | null> {
  const ref = await resolveStoredMediaRef(link, accountId, deps);
  if (!ref) return null;
  const download = deps.downloadObject ?? adminStoredMediaDeps.downloadObject;
  const object = await download(ref.bucket, ref.path);
  if (!object) throw new MediaAccessError(t("media.signFailed"));
  return {
    bucket: ref.bucket,
    path: ref.path,
    buffer: Buffer.isBuffer(object.data)
      ? object.data
      : Buffer.from(object.data),
    contentType: object.contentType ?? null,
  };
}
