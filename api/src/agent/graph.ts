import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { IDK_MESSAGE } from '../config.js';
import { tokenize } from '../retrieval/embeddings.js';
import { searchKnowledge, type SectionHit } from '../knowledge/service.js';
import { getChatModel } from './llm.js';
import { ANSWER_SYSTEM, GRADE_SYSTEM, REWRITE_SYSTEM, ROUTE_SYSTEM, formatSections } from './prompts.js';

export const SMALLTALK_MESSAGE =
  'Hi! I answer questions about company policies, handbooks, runbooks and guidelines that your team can access, ' +
  'and I cite the document and section for every answer. What would you like to know?';

export const MAX_REWRITES = 1;

export interface Citation {
  docId: string;
  title: string;
  version: string;
  sectionId: string;
  section: string;
}

const State = Annotation.Root({
  question: Annotation<string>,
  /** Resolved from the API key by the server. Never derived from the question. */
  team: Annotation<string>,
  query: Annotation<string>,
  rewrites: Annotation<number>,
  intent: Annotation<'knowledge' | 'smalltalk'>,
  candidates: Annotation<SectionHit[]>,
  relevant: Annotation<SectionHit[]>,
  answer: Annotation<string>,
  citations: Annotation<Citation[]>,
  status: Annotation<'answered' | 'unknown' | 'smalltalk'>,
  trace: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});
type S = typeof State.State;

const toCitation = (h: SectionHit): Citation => ({
  docId: h.docId,
  title: h.title,
  version: h.version,
  sectionId: h.sectionId,
  section: h.chapterTitle ? `${h.chapterTitle} > ${h.sectionTitle}` : h.sectionTitle,
});

// ---- nodes -------------------------------------------------------------------

async function routeNode(s: S): Promise<Partial<S>> {
  const llm = await getChatModel();
  if (!llm) return { intent: 'knowledge', trace: ['route:knowledge'] };
  const out = await llm
    .withStructuredOutput(z.object({ route: z.enum(['knowledge', 'smalltalk']) }), { name: 'route' })
    .invoke([
      { role: 'system', content: ROUTE_SYSTEM },
      { role: 'user', content: s.question },
    ]);
  return { intent: out.route, trace: [`route:${out.route}`] };
}

async function smalltalkNode(): Promise<Partial<S>> {
  return { answer: SMALLTALK_MESSAGE, citations: [], status: 'smalltalk', trace: ['smalltalk'] };
}

async function retrieveNode(s: S): Promise<Partial<S>> {
  const candidates = await searchKnowledge(s.team, s.query);
  return { candidates, trace: [`retrieve:${candidates.length}`] };
}

async function gradeNode(s: S): Promise<Partial<S>> {
  if (s.candidates.length === 0) return { relevant: [], trace: ['grade:0'] };
  const llm = await getChatModel();
  if (!llm) {
    // Extractive mode: the reranker threshold already removed weak matches.
    return { relevant: s.candidates, trace: [`grade:${s.candidates.length}`] };
  }
  const out = await llm
    .withStructuredOutput(z.object({ relevant_labels: z.array(z.string()) }), { name: 'grade' })
    .invoke([
      { role: 'system', content: GRADE_SYSTEM },
      { role: 'user', content: `Question: ${s.question}\n\n${formatSections(s.candidates)}` },
    ]);
  const keep = new Set(out.relevant_labels.map((l) => l.trim().toUpperCase()));
  const relevant = s.candidates.filter((_, i) => keep.has(`S${i + 1}`));
  return { relevant, trace: [`grade:${relevant.length}`] };
}

async function rewriteNode(s: S): Promise<Partial<S>> {
  const llm = await getChatModel();
  let query: string;
  if (llm) {
    const res = await llm.invoke([
      { role: 'system', content: REWRITE_SYSTEM },
      { role: 'user', content: s.question },
    ]);
    const content = typeof res.content === 'string'
      ? res.content
      : res.content.map((part) => ('text' in part ? String(part.text) : '')).join('');
    query = content.trim().slice(0, 500) || s.question;
  } else {
    query = tokenize(s.question).join(' ') || s.question;
  }
  return { query, rewrites: s.rewrites + 1, trace: ['rewrite'] };
}

async function generateNode(s: S): Promise<Partial<S>> {
  const llm = await getChatModel();
  if (!llm) {
    // Extractive mode: return the best section verbatim, with its citation.
    const top = s.relevant[0];
    const c = toCitation(top);
    return {
      answer: `${top.content}\n\n(From ${c.title}, ${c.section}.)`,
      citations: [c],
      status: 'answered',
      trace: ['generate:extractive'],
    };
  }
  const out = await llm
    .withStructuredOutput(
      z.object({
        answerable: z.boolean().describe('false if the sections do not contain the answer'),
        answer: z.string().describe('The answer, or an empty string if not answerable'),
        citations: z.array(z.string()).describe('Labels of the sections used, e.g. ["S1"]'),
      }),
      { name: 'answer' },
    )
    .invoke([
      { role: 'system', content: ANSWER_SYSTEM },
      { role: 'user', content: `Question: ${s.question}\n\n${formatSections(s.relevant)}` },
    ]);

  // Citations must point at sections that were actually retrieved for this caller.
  const cited = [...new Set(out.citations.map((l) => l.trim().toUpperCase()))]
    .map((label) => s.relevant[Number(label.replace(/^S/, '')) - 1])
    .filter((h): h is SectionHit => Boolean(h));

  if (!out.answerable || !out.answer.trim() || cited.length === 0) {
    return { status: 'unknown', trace: ['generate:unanswerable'] };
  }
  return { answer: out.answer.trim(), citations: cited.map(toCitation), status: 'answered', trace: ['generate'] };
}

async function refuseNode(): Promise<Partial<S>> {
  // Identical reply whether the content is missing or restricted.
  return { answer: IDK_MESSAGE, citations: [], status: 'unknown', trace: ['refuse'] };
}

// ---- edges -------------------------------------------------------------------

function afterRoute(s: S): 'retrieve' | 'smalltalk' {
  return s.intent === 'smalltalk' ? 'smalltalk' : 'retrieve';
}

function afterGrade(s: S): 'generate' | 'rewrite' | 'refuse' {
  if (s.relevant.length > 0) return 'generate';
  return s.rewrites < MAX_REWRITES ? 'rewrite' : 'refuse';
}

function afterGenerate(s: S): 'refuse' | typeof END {
  return s.status === 'answered' ? END : 'refuse';
}

export const agentGraph = new StateGraph(State)
  .addNode('route', routeNode)
  .addNode('smalltalk', smalltalkNode)
  .addNode('retrieve', retrieveNode)
  .addNode('grade', gradeNode)
  .addNode('rewrite', rewriteNode)
  .addNode('generate', generateNode)
  .addNode('refuse', refuseNode)
  .addEdge(START, 'route')
  .addConditionalEdges('route', afterRoute, ['retrieve', 'smalltalk'])
  .addEdge('smalltalk', END)
  .addEdge('retrieve', 'grade')
  .addConditionalEdges('grade', afterGrade, ['generate', 'rewrite', 'refuse'])
  .addEdge('rewrite', 'retrieve')
  .addConditionalEdges('generate', afterGenerate, ['refuse', END])
  .addEdge('refuse', END)
  .compile();

export interface AgentResult {
  status: 'answered' | 'unknown' | 'smalltalk';
  answer: string;
  citations: Citation[];
  trace: string[];
}

export async function runAgent(question: string, team: string): Promise<AgentResult> {
  const final = await agentGraph.invoke({
    question,
    team,
    query: question,
    rewrites: 0,
    candidates: [],
    relevant: [],
    answer: '',
    citations: [],
  });
  return { status: final.status, answer: final.answer, citations: final.citations, trace: final.trace };
}
