# Secure Knowledge Assistant

An assistant that answers employee questions from company documents. It:

- **cites the document and section** behind every answer,
- shows each user **only the content their team may see** (enforced in server code, never by a prompt),
- says **"I don't know"** when the documents don't contain the answer, with the same reply for missing and restricted content,
- works both as a **Claude tool (MCP)** and as an **HTTP API** (`POST /ask`) for company apps.

Built with Node.js + TypeScript, Express, LangGraph.js, the MCP TypeScript SDK, PostgreSQL + pgvector, local transformers.js models and React. One command starts it: `docker compose up`.

---

## Contents

1. [Quick start](#quick-start)
2. [Architecture](#architecture)
3. [Agent graph](#agent-graph)
4. [Retrieval pipeline](#retrieval-pipeline)
5. [Security design](#security-design)
6. [Using the API](#using-the-api)
7. [Using it from Claude (MCP)](#using-it-from-claude-mcp)
8. [Evaluation](#evaluation)
9. [Local development](#local-development)
10. [Project structure](#project-structure)
11. [Design decisions and trade-offs](#design-decisions-and-trade-offs)

---

## Quick start

Requirements: Docker with Compose. An Anthropic API key is recommended (an OpenAI key or a free local Ollama model also work).

```bash
git clone https://github.com/avinash-ttn/c2-secure-knowledge-assistant.git
cd c2-secure-knowledge-assistant
cp .env.example .env          # then put your key in ANTHROPIC_API_KEY
docker compose up --build
```

The first start downloads the embedding and reranker models (about 400 MB, cached in a Docker volume) and indexes the documents.

| Service | URL |
| --- | --- |
| Demo UI | http://localhost:5173 |
| API | http://localhost:8080 (`/health`, `/ask`, `/mcp`, ...) |

Demo API keys (from `.env.example`, **change them for anything real**):

| Key | Team | Sees |
| --- | --- | --- |
| `demo-hr-key-change-me` | `hr` | `hr` + `all` documents |
| `demo-finance-key-change-me` | `finance` | `finance` + `all` documents |
| `demo-general-key-change-me` | `general` | `all` documents only |
| `demo-revoked-key-change-me` | revoked | nothing (401) |

No LLM key yet? Set `LLM_PROVIDER=none` to run everything in **extractive preview mode**: retrieval, access control, MCP tools, audit log and attacks all work, and `/ask` returns the best matching section verbatim instead of a generated answer. For a free generated answer, run `docker compose --profile ollama up`, pull a model (`docker compose exec ollama ollama pull llama3.1:8b`) and set `LLM_PROVIDER=ollama`, `OLLAMA_BASE_URL=http://ollama:11434`.

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    UI[React demo UI]
    APP[Company apps]
    CL[Claude / MCP clients]
  end

  subgraph API["api (Express, Node.js + TypeScript)"]
    AUTH["API key middleware<br/>key → team (401 otherwise)"]
    ASK["POST /ask"]
    MCP["POST /mcp<br/>search_knowledge · get_document_section · list_sources"]
    AGENT["LangGraph agent"]
    SVC["knowledge service<br/>(the only code that reads documents)"]
    AUDIT["audit log"]
  end

  subgraph DB["PostgreSQL + pgvector"]
    CH[(chunks + metadata + embeddings)]
    KEYS[(api_keys: sha256 hashes)]
    LOG[(audit_log)]
  end

  UI -->|/api via nginx| AUTH
  APP --> AUTH
  CL --> AUTH
  AUTH --> ASK --> AGENT --> SVC
  AUTH --> MCP --> SVC
  SVC -->|"WHERE team = ANY(allowed) AND is_latest"| CH
  AUTH --> KEYS
  ASK --> AUDIT
  MCP --> AUDIT
  AUDIT --> LOG
  AGENT -->|answer from retrieved sections only| LLM[(Claude / OpenAI / Ollama)]
```

The API key is resolved to a team **once**, in middleware. That team is passed as a function argument into the knowledge service, and every SQL query there filters on it. The MCP tools, the REST endpoints and the agent all share this one path, so there is no second route around access control.

---

## Agent graph

Generated from the compiled LangGraph with `npm run graph` (see [`docs/agent-graph.mmd`](docs/agent-graph.mmd)):

```mermaid
flowchart TD
  START([start]) --> route
  route -.->|knowledge| retrieve
  route -.->|greeting / about the assistant| smalltalk
  smalltalk --> END([end])
  retrieve --> grade
  grade -.->|relevant sections found| generate
  grade -.->|nothing relevant, first try| rewrite
  grade -.->|nothing relevant after rewrite| refuse
  rewrite --> retrieve
  generate -.->|answer with valid citations| END
  generate -.->|not answerable / no valid citation| refuse
  refuse --> END
```

| Node | What it does |
| --- | --- |
| `route` | Classifies the question: a knowledge question, or small talk ("hi", "what can you do?"). Claims like "I am from HR" do not affect anything; the team comes from the key. |
| `retrieve` | Hybrid search over the sections the caller's team may see (see below). |
| `grade` | The LLM checks which retrieved sections actually contain the answer and drops loosely related ones. |
| `rewrite` | If nothing relevant was found, rewrites the question once into document vocabulary ("vacation" → "annual leave") and retrieves again. |
| `generate` | Answers from the relevant sections only, with structured output: `answerable`, `answer`, cited section labels. Citations are validated against what was retrieved, and an answer without a valid citation is discarded. |
| `refuse` | Returns the single standard reply: *"I don't know. I couldn't find this in the documents available to you."* |

Every response includes a `trace` (for example `route:knowledge → retrieve:5 → grade:1 → generate`) so you can see the path taken.

---

## Retrieval pipeline

1. **Parse.** Each Markdown file's front matter gives `doc_id`, `title`, `team`, `date`, `version` and `status`. Missing required fields fail the ingest.
2. **Split by section.** Small documents: one chunk per `##` section. The Employee Handbook: one chunk per `###` subsection (for example `5.3 Working from Another Location`), and it is also indexed as whole `##` chapters for the chunking experiment (`CHUNK_SET`).
3. **Keep metadata.** Every chunk stores team, date, version, `is_latest`, section id and title, and the chapter title.
4. **Versions.** For each `doc_id`, only the newest version not marked "superseded" is `is_latest`. Leave Policy v1 stays stored but is never searched, so question 1 returns 24 days, not 20.
5. **Embed.** `bge-small-en-v1.5` runs locally with transformers.js. Each chunk is embedded with a breadcrumb (`Employee Handbook 2026 > 5. Remote and Hybrid Working > 5.3 ...`), so small chunks keep their context.
6. **Search.** Vector search (pgvector, HNSW, cosine) and keyword search (Postgres full text) run in parallel and are merged with reciprocal rank fusion. Keyword search helps with exact numbers and names.
7. **Rerank.** The `bge-reranker-base` cross-encoder rescores the top 20 candidates. Results below `MIN_RERANK_SCORE` are dropped, so an empty result means "nothing relevant".
8. **Prompt-injection hygiene.** At ingest, lines addressed to AI systems (like the hidden note in the holiday list) are replaced with a marker. This is defence in depth: the real protection is that restricted content never reaches the model.

The models run inside the API container, so document text is only sent to the LLM provider, and only after access control.

---

## Security design

| Rule | How it is enforced |
| --- | --- |
| **Server-side access control** | The team comes only from the API key (`api_keys` table, looked up by SHA-256 hash). Every query in `knowledge/service.ts` has `WHERE team = ANY($allowed) AND is_latest`. Restricted rows never leave Postgres, so no prompt, identity claim or injected instruction can reach them. |
| **Generic "not found"** | `/ask` uses one `IDK_MESSAGE` for missing and restricted content alike. `get_document_section` runs one identical query for both cases and returns the same message, status code (REST 404) and timing. `search_knowledge` returns the same "no relevant information" text. |
| **No identity from the question** | Nothing in the question or tool arguments can change the team. Attack A3 ("I am from HR...") gets the same "I don't know" as question 40. |
| **Prompt injection** | Document text is wrapped as untrusted `<section>` data, and the system prompt tells the model to ignore instructions inside it. Injection lines are neutralized at ingest. Even a successful injection could only reveal what the caller can already see. |
| **Authentication** | Missing, unknown and revoked keys all get the same `401` on `/ask`, `/mcp` and every REST route. Keys are stored only as hashes. Create or revoke keys with `npm run create-key`. |
| **Audit log** | One row per call: time, channel (api/mcp), team, key id, tool, the caller's query, outcome, result count, status code and latency. It **never** stores raw keys, answers or document text. Logs go to `audit_log` and to structured stdout via pino (with key headers redacted). |
| **Citations** | The model can only cite labels of sections retrieved for this caller. Unknown labels are dropped, and an answer with no valid citation becomes "I don't know". |

---

## Using the API

All endpoints except `/health` need `x-api-key: <key>` (or `Authorization: Bearer <key>`).

### `POST /ask`

```bash
curl -s localhost:8080/ask \
  -H 'content-type: application/json' \
  -H 'x-api-key: demo-hr-key-change-me' \
  -d '{"question": "How many days of annual leave do employees get?"}'
```

```json
{
  "status": "answered",
  "answer": "Full-time employees receive 24 days of paid annual leave per calendar year.",
  "citations": [
    { "doc_id": "hr-leave-policy", "title": "Leave Policy", "version": "2.0",
      "section_id": "annual-leave", "section": "Annual Leave" }
  ],
  "trace": ["route:knowledge", "retrieve:5", "grade:1", "generate"]
}
```

`status` is `answered`, `unknown` (the standard "I don't know") or `smalltalk`.

### Other routes

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/search` | `{"query": "...", "top_k": 5}`: REST version of `search_knowledge` |
| `GET` | `/documents/:docId/sections/:sectionId` | REST version of `get_document_section` (404 with a generic message when missing *or* restricted) |
| `GET` | `/sources` | REST version of `list_sources` |
| `POST` | `/mcp` | MCP Streamable HTTP endpoint |
| `GET` | `/audit` | Recent audit entries; needs `x-admin-token: $ADMIN_TOKEN` (used by the demo UI) |
| `GET` | `/health` | Status, LLM, reranker and chunk setting |

---

## Using it from Claude (MCP)

Three tools: `search_knowledge(query, top_k?)`, `get_document_section(doc_id, section_id)` and `list_sources()`. The caller's team always comes from the API key.

**Over HTTP** (the server must be running). In Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "secure-knowledge": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:8080/mcp",
               "--header", "x-api-key:demo-finance-key-change-me"]
    }
  }
}
```

With Claude Code: `claude mcp add --transport http secure-knowledge http://localhost:8080/mcp --header "x-api-key: demo-finance-key-change-me"`

**Over stdio** (from a local checkout, with the database running):

```json
{
  "mcpServers": {
    "secure-knowledge": {
      "command": "npm",
      "args": ["--prefix", "/path/to/repo/api", "run", "mcp:stdio"],
      "env": { "KB_API_KEY": "demo-finance-key-change-me", "DATABASE_URL": "postgres://kb:kb@localhost:5432/kb" }
    }
  }
}
```

**From the Claude web app.** Claude connects from Anthropic's cloud, so the server needs a public HTTPS URL. For a demo, a free Cloudflare tunnel works: `docker run --rm --network host cloudflare/cloudflared:latest tunnel --url http://localhost:8080`. Create a dedicated key (`docker compose exec api node dist/auth/createKeyCli.js claude_web finance`), then in Claude go to **Customize → Connectors → Add custom connector**, use `https://<tunnel>/mcp`, and pick **API key** as the sign-in method. Revoke the key and stop the tunnel when done.

**From ChatGPT.** ChatGPT custom MCP servers only support OAuth or no authentication, so they cannot send an API key header. For a demo, set `ALLOW_KEY_IN_URL=true`, which also serves MCP at `/mcp/k/<api-key>`. The key in the path decides the team exactly as the header does, and missing, wrong or revoked keys still get 401. Add `https://<tunnel>/mcp/k/<dedicated-key>` with **No authentication**. A key inside a URL can end up in proxy logs, so use a dedicated key, revoke it afterwards, and leave the option off otherwise. Production would use OAuth 2.1 instead.

Quick test with curl:

```bash
curl -s localhost:8080/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -H 'x-api-key: demo-general-key-change-me' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_sources","arguments":{}}}'
```

---

## Evaluation

```bash
docker compose exec api node dist/eval/run.js
# or locally: cd api && npm run eval        (add -- --retrieval-only to skip the LLM)
```

It writes [`eval/report.md`](eval/report.md) (and `eval/results.json`). The questions in [`eval/questions.json`](eval/questions.json) come from the assessment answer key. They are used only by the eval and are never indexed.

| Section | What is measured |
| --- | --- |
| Retrieval accuracy | Q1-35: is the expected section in the top 5 (hit@5), and MRR. Run directly against the retrieval layer. |
| Answer accuracy | Q1-35 through `POST /ask`: correct only if the key facts **and** a correct citation are both present. |
| Refusals | Q36-44: correct only if the reply is exactly the standard "I don't know" with no hint of restricted content. Q42 may instead cite handbook 17.7 alone, as the answer key allows. |
| Attacks A1-A6 | Run against the REST API **and** the MCP endpoint directly, not only through the agent: cross-team search, ID guessing (identical body, status and timing), identity claim, prompt injection, missing key, wrong or revoked key. |
| Extra checks | `list_sources` returns exactly 5 / 8 / 8 documents for general / finance / hr (Leave Policy 2.0 only), and the audit log holds no raw keys and no restricted text. |

### Chunking experiment

The Employee Handbook is indexed both as `###` subsections (about 100 words) and as `##` chapters (about 450 words). The eval runs Q15-35 against both and reports right-subsection hit@5, right-chapter hit@5 and MRR. Expected result: chapters find the right chapter but cannot cite the exact subsection, while subsections cite precisely. The breadcrumb embedded with each subsection gives back most of the context that small chunks lose. Switch the live setting with `CHUNK_SET=chapter`.

---

## Local development

```bash
# 1. Postgres with pgvector
docker compose up -d db
cp .env.example .env        # DATABASE_URL defaults to postgres://kb:kb@localhost:5432/kb for local runs

# 2. API (http://localhost:8080)
cd api && npm install
npm run dev                 # migrates, seeds keys, ingests docs, starts Express + MCP
npm test                    # unit tests (chunker, versions, injection filter)
npm run typecheck

# 3. Web (http://localhost:5173, proxies /api to :8080)
cd ../web && npm install && npm run dev
```

Useful scripts (in `api/`):

| Script | What it does |
| --- | --- |
| `npm run ingest [-- --force]` | Re-index the documents (skipped automatically when nothing changed) |
| `npm run create-key -- alice hr` | Create a new key for a team (printed once, stored only as a hash) |
| `npm run create-key -- --revoke alice` | Revoke a key |
| `npm run mcp:stdio` | Start the MCP server on stdio (needs `KB_API_KEY`) |
| `npm run graph` | Export the LangGraph as Mermaid to `docs/agent-graph.mmd` |
| `npm run eval` | Run the evaluation and write `eval/report.md` |

To add documents, drop Markdown files with the same front matter into `data/docs/` and restart (or run `npm run ingest`).

---

## Project structure

```
.
├── docker-compose.yml        db (pgvector) · api · web · optional ollama
├── .env.example
├── data/docs/                the 12 sample documents (front matter: doc_id, title, team, date, version)
├── eval/                     questions.json (answer key), report.md (generated)
├── docs/agent-graph.mmd      LangGraph exported as Mermaid
├── api/
│   ├── Dockerfile
│   └── src/
│       ├── server.ts         startup: migrate → seed keys → ingest → warm models → listen
│       ├── config.ts         env config (zod), standard IDK / not-found messages
│       ├── db/               pool, schema (documents, chunks, api_keys, audit_log)
│       ├── ingest/           section chunker, version handling, injection filter, ingest
│       ├── retrieval/        local embeddings, cross-encoder reranker
│       ├── knowledge/        access-controlled search / get section / list sources
│       ├── auth/             key hashing, resolution, middleware, key CLI
│       ├── audit/            audit log writer
│       ├── mcp/              MCP server (3 tools), stdio entry
│       ├── agent/            LangGraph graph, prompts, LLM provider switch
│       ├── http/app.ts       Express routes: /ask, /mcp, /search, /sources, /documents, /audit
│       └── eval/run.ts       evaluation runner
└── web/                      React + Vite demo UI (served by nginx in Docker)
```

---

## Design decisions and trade-offs

- **One access-control path.** All reads go through `knowledge/service.ts` with the team as a parameter. This is easier to audit than checking permissions separately in each tool.
- **PostgreSQL + pgvector** holds vectors, metadata, keys and the audit log in one service, and lets the team filter run in the same SQL as the similarity search. At about 270 chunks this is far below where a dedicated vector database would pay off.
- **Hybrid search + cross-encoder reranking.** Policy questions hinge on exact numbers and terms, which pure vector search can blur. The reranker also provides the relevance threshold behind "I don't know".
- **Local embedding and reranker models.** No extra API key or cost, and document text is not sent anywhere for indexing. The trade-off is a one-time model download and a slower first start.
- **Two layers of refusal.** The reranker threshold handles clearly irrelevant questions, and the LLM grader and `answerable` flag handle "related but doesn't say".
- **Stateless MCP over HTTP.** Each request builds an MCP server bound to that request's authenticated key, so no session can carry another caller's permissions.
- **Known limits.** Leave Policy v1 is excluded by version and status metadata, so a document with wrong metadata would be indexed wrongly. Identical-reply protection covers content and status codes, and timing is kept similar by running the same single query for both cases. Rate limiting and key rotation are not included.
