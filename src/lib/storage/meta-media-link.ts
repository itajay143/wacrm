import { getT } from "@/lib/i18n/translate";
import {
  parseMediaUrl,
} from "./media-ref";
import {
  adminMediaAccessDeps,
  accountOwnsMedia,
  MediaAccessError,
  type MediaAccessDeps,
} from "./media-access";

const t = getT("LibErrors");

/** Meta's media CDN URLs expire; 24h covers a single send. */
export const META_MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;

const SIGNED_CACHE_LIMIT = 500;
const signedForMeta = new Map<string, { url: string; expiresAt: number }>();

export function __resetSignedMediaCache(): void {
  signedForMeta.clear();
}

/**
 * Turn a stored `chat-media` / `flow-media` link into a short-lived
 * signed URL that Meta's servers can fetch (Cloud API send path).
 */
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
