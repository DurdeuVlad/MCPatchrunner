// Test construction helpers only; every enumerable nested response passed to the adapter has the documented Core envelope shape.
const changelogText = new WeakMap();
const releaseTypes = { release: 1, beta: 2, alpha: 3 };
export const projectUrl = project => `https://www.curseforge.com/minecraft/mc-mods/project-${project}`;
export const fileUrl = (project, id) => `${projectUrl(project)}/files/${id}`;

export function coreFile(id, options = {}) {
  const project = Number(options.modId ?? 42), numeric = Number(id);
  const file = {
    id: numeric,
    gameId: options.gameId ?? 432,
    modId: project,
    isAvailable: options.isAvailable ?? true,
    displayName: options.displayName ?? `Version ${id}`,
    fileName: options.fileName ?? `example-${id}.jar`,
    releaseType: options.releaseType ?? releaseTypes.release,
    fileStatus: options.fileStatus ?? 4,
    fileDate: options.fileDate ?? '2026-12-01T10:00:00Z',
    downloadUrl: options.downloadUrl ?? `https://edge.forgecdn.net/files/${project}/${numeric}/example-${id}.jar`,
    gameVersions: options.gameVersions ?? ['1.21.1', 'fabric']
  };
  const links = Array.isArray(options.changelogLinks) ? options.changelogLinks.map(link => `<a href="${link}">source</a>`).join('') : '';
  const html = `${options.changelog ?? '<p>Changes</p>'}${links}`;
  if (options.changelog !== null) changelogText.set(file, html);
  return file;
}

export function coreMod(project, overrides = {}) {
  const links = { websiteUrl: projectUrl(project), ...(overrides.links ?? {}) };
  return { data: { id: Number(project), gameId: 432, name: `Project ${project}`, slug: `project-${project}`, ...overrides, links } };
}
export function corePage(files, pagination = {}) {
  return { data: files, pagination: { index: 0, pageSize: Math.max(1, files.length), resultCount: files.length, totalCount: files.length, ...pagination } };
}
export function coreFixture(project, pages, options = {}) {
  const changelogs = {};
  for (const page of pages) for (const file of page.data) {
    if (changelogText.has(file)) changelogs[String(file.id)] = { data: changelogText.get(file) };
  }
  for (const [id, envelope] of Object.entries(options.changelogs ?? {})) {
    if (envelope === null) delete changelogs[id]; else changelogs[id] = envelope;
  }
  return { mod: coreMod(project, options.mod), filePages: pages, changelogs };
}
export function completeFixture(project, lists, options = {}) {
  const arrays = lists.map(page => Array.isArray(page) ? page : page.files ?? page.data);
  const pageSize = Math.max(1, ...arrays.map(files => files.length)), totalCount = arrays.reduce((count, files) => count + files.length, 0);
  let index = 0;
  const pages = arrays.map(files => {
    const envelope = { data: files, pagination: { index, pageSize, resultCount: files.length, totalCount } };
    index += files.length;
    return envelope;
  });
  return coreFixture(project, pages, options);
}
