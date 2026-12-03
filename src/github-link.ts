/** Canonicalize exact public GitHub release-tag links without fetching them. */
export function canonicalGithubReleaseLink(value: string): string | null {
  if (typeof value !== 'string' || value.includes('?') || value.includes('#')) return null;
  try {
    const url = new URL(value);
    const match = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)\/releases\/tag\/(.+)$/.exec(url.pathname);
    if (url.protocol !== 'https:' || url.host !== 'github.com' || url.username || url.password || url.search || url.hash || !match || ['.', '..'].includes(match[2]!)) return null;
    return `https://github.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}/releases/tag/${match[3]!}`;
  } catch { return null; }
}
