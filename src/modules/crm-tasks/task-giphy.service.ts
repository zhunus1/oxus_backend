import { Injectable, ServiceUnavailableException } from "@nestjs/common";

@Injectable()
export class TaskGiphyService {
  async resolve(id: string) {
    const key = process.env.GIPHY_API_KEY;
    if (!key) throw new ServiceUnavailableException("Giphy is not configured");
    const url = new URL("https://api.giphy.com/v1/gifs/" + encodeURIComponent(id));
    url.searchParams.set("api_key", key);
    try {
      const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3500) });
      if (res.status === 404 || res.status === 410) return { id, available: false, url: null };
      if (!res.ok) throw new Error();
      const value = await res.json();
      if (value.meta?.status === 404 || value.meta?.status === 410) return { id, available: false, url: null };
      const image = value.data?.images?.original?.url;
      if (value.data?.id !== id || typeof image !== "string") throw new Error();
      const media = new URL(image);
      if (media.protocol !== "https:" || !media.hostname.endsWith(".giphy.com")) throw new Error();
      return { id, available: true, url: media.href };
    } catch {
      throw new ServiceUnavailableException("Giphy temporarily unavailable");
    }
  }
}
