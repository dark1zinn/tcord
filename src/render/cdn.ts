/**
 * Addresses of pictures on Discord's servers.
 * https://docs.discord.food/reference#cdn-formatting
 */
import type { Attachment } from "../engine/generated/Attachment.ts";
import type { EmbedMedia } from "../engine/generated/EmbedMedia.ts";
import type { Member } from "../engine/generated/Member.ts";
import type { Sticker } from "../engine/generated/Sticker.ts";
import type { User } from "../engine/generated/User.ts";

const CDN = "https://cdn.discordapp.com";
const MEDIA = "https://media.discordapp.net";
/** What the servers accept. Requests go up to the next one. */
const SIZES = [16, 32, 48, 64, 96, 128, 256, 480, 512, 1024, 2048, 4096];

const sized = (pixels: number): number => SIZES.find((size) => size >= pixels) ?? 4096;

export interface Remote {
  url: string;
  animated: boolean;
}

const hashed = (path: string, hash: string, pixels: number): Remote => {
  const animated = hash.startsWith("a_");
  const url = `${CDN}/${path}/${hash}.${animated ? "gif" : "png"}?size=${sized(pixels)}`;
  return { url, animated };
};

/** The picture for this server, else the user's, else Discord's default one. */
export function avatar(
  user: User,
  member: Member | null,
  guildId: string | null,
  pixels: number,
): Remote {
  if (member?.avatar && guildId) {
    return hashed(`guilds/${guildId}/users/${user.id}/avatars`, member.avatar, pixels);
  }
  if (user.avatar) return hashed(`avatars/${user.id}`, user.avatar, pixels);
  const index = /^\d+$/.test(user.id) ? (BigInt(user.id) >> 22n) % 6n : 0n;
  return { url: `${CDN}/embed/avatars/${index}.png`, animated: false };
}

export const avatarDecoration = (asset: string): string =>
  `${CDN}/avatar-decoration-presets/${asset}.png?size=96&passthrough=false`;

export const guildIcon = (guildId: string, icon: string, pixels: number): Remote =>
  hashed(`icons/${guildId}`, icon, pixels);

export const emoji = (id: string, animated: boolean, pixels: number): Remote => ({
  url: `${CDN}/emojis/${id}.${animated ? "gif" : "png"}?size=${sized(pixels)}`,
  animated,
});

/** Null for Lottie stickers, which are drawings and not pictures. */
export function sticker(item: Sticker, pixels: number): Remote | null {
  if (item.format === 3) return null;
  const extension = item.format === 4 ? "gif" : "png";
  return {
    url: `${MEDIA}/stickers/${item.id}.${extension}?size=${sized(pixels)}`,
    animated: item.format === 2 || item.format === 4,
  };
}

/** A smaller copy from Discord's proxy, which keeps the signature in the address. */
export function attachment(item: Attachment, width: number, height: number): Remote {
  const url = item.proxyUrl ?? item.url;
  // The proxy drops all but the first frame when it resizes.
  if (item.contentType === "image/gif") return { url, animated: true };
  const separator = url.includes("?") ? "&" : "?";
  return { url: `${url}${separator}width=${width}&height=${height}`, animated: false };
}

/** Other people's servers are only reached through Discord's proxy. */
export function embedMedia(media: EmbedMedia): Remote {
  const animated = [media.url, media.proxyUrl].some(
    (url) => url && /\.gif$/i.test(url.replace(/[?#].*$/, "")),
  );
  return { url: media.proxyUrl ?? media.url, animated };
}
