import { GenericHtml5VideoAdapter } from "./genericHtml5Adapter";
import { NetflixAdapter } from "./netflixAdapter";
import type { VideoAdapter } from "./types";
import { YouTubeAdapter } from "./youtubeAdapter";

export function createSiteAdapter(
  hostname: string = window.location.hostname
): VideoAdapter {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    return new YouTubeAdapter();
  }
  if (host === "netflix.com" || host.endsWith(".netflix.com")) {
    return new NetflixAdapter();
  }
  return new GenericHtml5VideoAdapter();
}
