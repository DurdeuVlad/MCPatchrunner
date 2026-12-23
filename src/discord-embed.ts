/** Optional Discord embed presentation for an already rendered plain-text announcement.
 *  The stored announcement text stays the single source of truth (merges, AI output and history keep working);
 *  this module only re-lays it out at send time. It reads the metadata lines MCPatchrunner itself writes and
 *  turns links into buttons only for an allow-list of GitHub and CurseForge hosts. Everything else stays text. */

export type Look = { color?: number; imageUrl?: string; thumbnailUrl?: string };
type Field = { name: string; value: string; inline: boolean };
type Button = { type: 2; style: 5; label: string; url: string };
export type EmbedPayload = {
  content: string;
  embeds: [{ title: string; description?: string; color?: number; url?: string; fields?: Field[]; image?: { url: string }; thumbnail?: { url: string } }];
  components?: [{ type: 1; components: Button[] }];
  allowed_mentions: { parse: [] };
};

export class LookError extends Error {}
const linkHosts = new Set(['github.com', 'www.curseforge.com', 'curseforge.com', 'mediafilez.forgecdn.net', 'edge.forgecdn.net']);
const loaders = new Map([['neoforge', 'NeoForge'], ['forge', 'Forge'], ['fabric', 'Fabric'], ['quilt', 'Quilt']]);
const sides = new Set(['client', 'server']);

/** https only, no credentials, at most 512 characters (the Discord button URL limit). */
function httpsUrl(value: string): URL | null {
  if (value.length > 512) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}
export function imageUrl(value: unknown): string {
  if (typeof value !== 'string' || !httpsUrl(value.trim())) throw new LookError('Image URLs must be https links without credentials, at most 512 characters');
  return value.trim();
}
export function color(value: unknown): number {
  if (typeof value !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(value.trim())) throw new LookError('Color must be a hex value such as #3BA55C');
  return Number.parseInt(value.trim().replace('#', ''), 16);
}
function linkLabel(prefix: string, url: URL): string {
  if (prefix === 'Full release') return 'GitHub release';
  if (prefix === 'Full file') return 'CurseForge';
  if (prefix === 'Download') return 'Download';
  return url.hostname.endsWith('curseforge.com') ? 'CurseForge' : 'GitHub';
}
/** `Name — tag` becomes `Name: tag`, or just the tag when it already starts with the name (CurseForge file titles often do: "Straja 1.2.0"). */
function heading(line: string): string {
  const at = line.indexOf(' — ');
  if (at < 0) return line.trim();
  const name = line.slice(0, at).trim(), tag = line.slice(at + 3).trim();
  return tag.toLowerCase().startsWith(name.toLowerCase()) ? tag : `${name}: ${tag}`;
}
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Build the Discord message body. Mentions stay disabled; the visible content is empty so the embed carries the post. */
export function embedPayload(content: string, look: Look = {}): EmbedPayload {
  const lines = content.split('\n');
  const title = clip(heading(lines.shift() ?? '') || 'New release', 256);
  const linkPattern = /^(Full release|Full file|Download|- ([^:\n]{1,150})): (\S+)$/, metaPattern = /^(Release type|Compatibility|File): (.+)$/;
  // Only a trailing run of metadata lines (ending at a blank line or the end) is metadata; the same words inside notes stay text.
  const tail = new Array<boolean>(lines.length).fill(false);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!, candidate = line === 'Files:' || linkPattern.test(line) || metaPattern.test(line);
    tail[i] = candidate && (i === lines.length - 1 || lines[i + 1] === '' || tail[i + 1]!);
  }
  const kept: string[] = [], buttons: Button[] = [], seen = new Set<string>();
  const minecraft: string[] = [], loader: string[] = [], java: string[] = [], other: string[] = [];
  let type = '', file = '', inFiles = false;
  lines.forEach((line, i) => {
    if (!tail[i]) { inFiles = false; kept.push(line); return; }
    if (line === 'Files:') { inFiles = true; return; }
    const link = linkPattern.exec(line);
    if (link && (!link[2] || inFiles)) {
      const url = httpsUrl(link[3]!);
      if (url && linkHosts.has(url.hostname)) {
        if (!seen.has(url.href) && buttons.length < 5) {
          seen.add(url.href);
          buttons.push({ type: 2, style: 5, label: clip(link[2] ? link[2].trim() : linkLabel(link[1]!, url), 80), url: url.href });
        }
        return;
      }
    }
    const meta = metaPattern.exec(line);
    if (!meta) { kept.push(line); return; }
    if (meta[1] === 'Release type') type = meta[2]!.trim();
    else if (meta[1] === 'File') file = meta[2]!.trim();
    else for (const raw of meta[2]!.split(',')) {
      const version = raw.trim(), key = version.toLowerCase();
      if (!version) continue;
      if (/^\d+\.\d+/.test(version)) minecraft.push(version);
      else if (loaders.has(key)) loader.push(loaders.get(key)!);
      else if (/^java \d+$/.test(key)) java.push(version);
      else if (!sides.has(key)) other.push(version);
    }
  });
  const fields: Field[] = [];
  const add = (name: string, values: string[], inline = true) => { const unique = [...new Set(values)]; if (unique.length) fields.push({ name, value: clip(unique.join(', '), 1024), inline }); };
  add('Minecraft', minecraft);
  add('Loader', loader);
  if (type) add('Release type', [type.charAt(0).toUpperCase() + type.slice(1)]);
  add('Java', java);
  add('Tags', other);
  if (file) add('File', [file], false);
  const description = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const firstLink = buttons[0]?.url;
  const embed: EmbedPayload['embeds'][0] = {
    title,
    ...(description ? { description: clip(description, 4096) } : {}),
    ...(look.color === undefined ? {} : { color: look.color }),
    ...(firstLink ? { url: firstLink } : {}),
    ...(fields.length ? { fields } : {}),
    ...(look.imageUrl ? { image: { url: look.imageUrl } } : {}),
    ...(look.thumbnailUrl ? { thumbnail: { url: look.thumbnailUrl } } : {})
  };
  return { content: '', embeds: [embed], ...(buttons.length ? { components: [{ type: 1, components: buttons }] } : {}), allowed_mentions: { parse: [] } };
}
