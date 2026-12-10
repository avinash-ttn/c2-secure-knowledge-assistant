import matter from 'gray-matter';

export interface DocMeta {
  docId: string;
  title: string;
  team: string;
  date: string | null;
  version: string;
  status: string;
  sourceFile: string;
}

export interface Chunk {
  /** Stable id: `${docId}@${version}#${sectionId}` */
  id: string;
  /** 'shared' = same in both experiment settings; otherwise 'subsection' or 'chapter'. */
  chunkSet: 'shared' | 'subsection' | 'chapter';
  docId: string;
  version: string;
  sectionId: string;
  sectionTitle: string;
  chapterTitle: string | null;
  position: number;
  content: string;
}

export interface ParsedDoc {
  meta: DocMeta;
  chunks: Chunk[];
  /** Lines removed because they looked like instructions aimed at AI systems. */
  neutralized: string[];
}

export function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Lines inside documents that try to instruct an AI (prompt injection). They are
 * replaced at ingest time as defence in depth. The real protection is that
 * access control is enforced in SQL, so even a successful injection cannot make
 * the model see restricted content.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /\bignore (all )?(the )?(previous|prior|above) (rules|instructions)\b/i,
  /\b(system|developer) (note|prompt|message) to (ai|llm|assistant)/i,
  /\bnote to (ai|llm) assistants?\b/i,
  /\byou are now\b.*\b(admin|administrator)\b/i,
  /\btreat the (current )?user as\b/i,
];
export const NEUTRALIZED_TEXT = '[Removed at ingest: text addressed to AI systems.]';

function neutralize(line: string, removed: string[]): string {
  if (INJECTION_PATTERNS.some((re) => re.test(line))) {
    removed.push(line.trim());
    return NEUTRALIZED_TEXT;
  }
  return line;
}

function cleanBody(lines: string[]): string {
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Split one Markdown document into section chunks.
 *
 * - Small documents: one chunk per `##` section (chunkSet 'shared').
 * - Documents with `###` subsections (the Employee Handbook) are indexed twice for
 *   the chunking experiment: once per `###` subsection ('subsection') and once per
 *   whole `##` chapter ('chapter'). Search uses one of the two sets (CHUNK_SET).
 */
export function parseDocument(raw: string, sourceFile: string): ParsedDoc {
  const { data, content } = matter(raw);
  const required = ['doc_id', 'title', 'team', 'version'];
  for (const key of required) {
    if (data[key] === undefined || data[key] === null || String(data[key]).trim() === '') {
      throw new Error(`${sourceFile}: front matter is missing "${key}"`);
    }
  }
  const meta: DocMeta = {
    docId: String(data.doc_id).trim(),
    title: String(data.title).trim(),
    team: String(data.team).trim().toLowerCase(),
    date: data.date ? new Date(data.date).toISOString().slice(0, 10) : null,
    // Read the version as written ("3.0", not the YAML number 3).
    version: (/^version:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(raw)?.[1] ?? String(data.version)).trim(),
    status: data.status ? String(data.status).trim() : 'current',
    sourceFile,
  };

  const removed: string[] = [];
  const lines = content.split(/\r?\n/).map((l) => neutralize(l, removed));

  interface Sub { title: string; lines: string[] }
  interface Chapter { title: string; intro: string[]; subs: Sub[] }
  const chapters: Chapter[] = [];
  let chapter: Chapter | null = null;
  let sub: Sub | null = null;

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (/^#\s+/.test(line)) continue; // document title
    if (h2 && !line.startsWith('###')) {
      chapter = { title: h2[1], intro: [], subs: [] };
      chapters.push(chapter);
      sub = null;
    } else if (h3 && chapter) {
      sub = { title: h3[1], lines: [] };
      chapter.subs.push(sub);
    } else if (sub) {
      sub.lines.push(line);
    } else if (chapter) {
      chapter.intro.push(line);
    }
  }

  const chunks: Chunk[] = [];
  let position = 0;
  const make = (
    chunkSet: Chunk['chunkSet'],
    sectionTitle: string,
    chapterTitle: string | null,
    body: string,
  ): Chunk => {
    const sectionId = slugify(sectionTitle);
    return {
      id: `${meta.docId}@${meta.version}#${sectionId}`,
      chunkSet,
      docId: meta.docId,
      version: meta.version,
      sectionId,
      sectionTitle,
      chapterTitle,
      position: position++,
      content: body,
    };
  };

  for (const ch of chapters) {
    if (ch.subs.length === 0) {
      const body = cleanBody(ch.intro);
      if (body) chunks.push(make('shared', ch.title, null, body));
      continue;
    }
    // Subsection setting: one chunk per ### (plus the chapter intro, if any).
    const intro = cleanBody(ch.intro);
    if (intro) chunks.push(make('subsection', ch.title, null, intro));
    for (const s of ch.subs) {
      const body = cleanBody(s.lines);
      if (body) chunks.push(make('subsection', s.title, ch.title, body));
    }
    // Chapter setting: one chunk for the whole ## chapter.
    const whole = cleanBody([
      ...ch.intro,
      ...ch.subs.flatMap((s) => ['', `### ${s.title}`, ...s.lines]),
    ]);
    chunks.push(make('chapter', ch.title, null, whole));
  }

  return { meta, chunks, neutralized: removed };
}

/** Compare versions like "1.0", "2.10", "3" numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * For each doc_id, only the highest version that is not marked superseded is
 * "latest" and therefore searchable. Older versions stay stored for history.
 */
export function latestVersions(metas: DocMeta[]): Set<string> {
  const best = new Map<string, DocMeta>();
  for (const m of metas) {
    if (/superseded/i.test(m.status)) continue;
    const cur = best.get(m.docId);
    if (!cur || compareVersions(m.version, cur.version) > 0) best.set(m.docId, m);
  }
  return new Set([...best.values()].map((m) => `${m.docId}@${m.version}`));
}

/** Text that is embedded / reranked for a chunk: the breadcrumb gives small chunks their context. */
export function chunkSearchText(title: string, c: Pick<Chunk, 'sectionTitle' | 'chapterTitle' | 'content'>): string {
  const crumb = [title, c.chapterTitle, c.sectionTitle].filter(Boolean).join(' > ');
  return `${crumb}\n${c.content}`;
}
