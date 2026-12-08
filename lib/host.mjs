/**
 * dsh-scihub — fetch a paper's PDF from Sci-Hub by DOI or article URL
 * (host-only Cordis plugin).
 *
 * Registers two model tools:
 *   - `scihub_pdf`  — one DOI or URL → one PDF.
 *   - `scihub_batch` — a list of DOIs → many PDFs, one summary.
 *
 * Input resolution for `scihub_pdf` (exactly one of `doi` / `url`):
 *   doi  — bare DOI or a doi.org link → fetched through the mirrors.
 *   url  — the DOI is read out of the URL (`.../doi/10.1038/nature12373`) or,
 *          for a page with no DOI in it, out of the page markup
 *          (`citation_doi` meta tag, else the first DOI on the page) → fetched
 *          through the mirrors. A `.pdf` link is downloaded as-is first; if the
 *          server refuses the bytes (paywall / cookie gate) and the link also
 *          names a DOI, the mirror walk takes over.
 *
 * The mirror list is data, not code: `lib/mirrors.json` holds it and is
 * re-read on every call, so `node update-mirrors.mjs` refreshes it in place
 * and the next download uses the new list — no DSH restart. A bundle patch
 * can override the list outright (`config.mirrors`) or point at another file
 * (`config.mirrorFile`).
 *
 * Mirror survival is a snapshot, not a fact: probed 2026-10-29 against 24
 * candidate domains, each verified to actually return a `%PDF` download:
 *   - live: sci-hub.usualwant.com, sci-hub.ee, sci-hub.in, sci-hub.ren — all
 *     serve `<embed id="pdf" src="https://sci.bban.top/pdf/<doi>.pdf#view=FitH">`.
 *   - sci-hub.jp (the original request) answers every path with a 610-byte
 *     ad-only shell: parked, not a mirror any more, so it is not in the list.
 *   - dead or walled: see the comment in update-mirrors.mjs.
 * The mirror that last succeeded is tried first, so a list entry that dies
 * costs nothing after the first failure.
 * Some mirrors occasionally answer with a Cloudflare Turnstile "Verification"
 * page; that is reported as status `challenge`, not silently as "not found".
 *
 * Note: Sci-Hub is a shadow library. Availability and legality vary by
 * jurisdiction, so the tools report what they actually got and never invent a
 * successful download.
 *
 * Constraints: ESM `.mjs`, no dependencies, no `@deepseek-ai/*` imports, plain
 * JavaScript. Only `node:` builtins are used.
 */

import { copyFile, link, mkdir, open, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

import { config, resolveConfig } from './config.mjs';
import {
	contentType,
	errorMessage,
	findPdfUrl,
	httpGet,
	isChallenge,
	isPdf,
	PAGE_TIMEOUT_MS,
	PDF_TIMEOUT_MS,
	setProxy,
	truncationReason,
} from './http.mjs';
import { buildFileNameStem, buildPdfFileName, DEFAULT_FILE_NAME_TEMPLATE, parseCitation } from './naming.mjs';
import { orderMirrors, refreshMirrors, rememberMirror, resolveMirrors } from './mirrors.mjs';
import {
	downloadExtension, libgenDownload, libgenSearch, resolveLibgenMirrors,
} from './libgen.mjs';
import {
	zlibStatus, zlibSearch, zlibGetBook, zlibDownload, zlibProfile, zlibSaved,
	zlibHistory, zlibCheckDomains, zlibDeleteHistory,
	STATUS_NOT_CONFIGURED, STATUS_SESSION_EXPIRED, STATUS_DOMAIN_UNREACHABLE,
	STATUS_QUOTA_EXHAUSTED,
} from './zlib-api.mjs';
import { lookupMetadata } from './metasource.mjs';
import {
	metaRead, metaPreview, metaCommit,
	STATUS_UNSUPPORTED_FORMAT, STATUS_BAD_META, STATUS_TOKEN_EXPIRED, STATUS_WRITE_FAILED,
} from './zlib-meta.mjs';

export const name = 'scihub';
export const inject = ['tools'];

const STATUS_DOWNLOADED = 'downloaded';
const STATUS_NOT_FOUND = 'not_found';
const STATUS_CHALLENGE = 'challenge';
const STATUS_ERROR = 'error';
const STATUS_PARTIAL = 'partial';
const STATUS_FAILED = 'failed';

const MAX_BATCH = 50;
/** In-flight papers per batch. Small on purpose: each can buffer 150 MB. */
const BATCH_CONCURRENCY = 4;

const CONFIG_DEFAULTS = {
	/** Explicit mirror list; when set it wins over the JSON file. */
	mirrors: [],
	/** Path to a JSON file holding { "mirrors": [...] }. */
	mirrorFile: '',
	/**
	 * Human-friendly PDF name template. Placeholders: {title} {year}
	 * {firstAuthor} {author} {authors} {journal} {doi} {stem} {n}
	 * {index} {total}. {n} is the zero-padded batch position. Set it to
	 * an empty string to restore the old DOI-based names.
	 */
	fileNameTemplate: DEFAULT_FILE_NAME_TEMPLATE,
	/** Explicit LibGen mirror list; when set it wins over libgen-mirrors.json. */
	libgenMirrors: [],
	/**
	 * Proxy URL for every outbound request (e.g. http://127.0.0.1:7897).
	 * Empty = use HTTPS_PROXY / HTTP_PROXY / ALL_PROXY from the environment,
	 * or connect directly when none is set. Literal local/private targets are
	 * never sent through an environment proxy.
	 */
	proxy: '',
};

/**
 * Standard Schema config. Cordis reads `Config['~standard'].validate(...)`;
 * this package cannot import `@deepseek-ai/schemastery` (it lives outside the
 * profile's node_modules tree), so the helper is hand-rolled in config.mjs.
 */
export const Config = config(CONFIG_DEFAULTS, (value) => {
	const issues = [];
	if (!Array.isArray(value.mirrors)) {
		issues.push('`mirrors` must be an array of mirror URLs.');
	} else if (value.mirrors.some((entry) => typeof entry !== 'string')) {
		issues.push('`mirrors` must contain only strings.');
	}
	if (typeof value.mirrorFile !== 'string') {
		issues.push('`mirrorFile` must be a string path.');
	}
	if (typeof value.fileNameTemplate !== 'string') {
		issues.push('`fileNameTemplate` must be a string.');
	}
	if (!Array.isArray(value.libgenMirrors)) {
		issues.push('`libgenMirrors` must be an array of mirror URLs.');
	} else if (value.libgenMirrors.some((entry) => typeof entry !== 'string')) {
		issues.push('`libgenMirrors` must contain only strings.');
	}
	if (typeof value.proxy !== 'string') {
		issues.push('`proxy` must be a string URL.');
	}
	return issues;
});

// ── tool descriptions ───────────────────────────────────────────────────────

const DESCRIPTION =
	'Download a paper PDF and save it under `scihub/` in the session workspace. Pass `doi` (bare DOI or doi.org link) to fetch the paper through Sci-Hub mirrors, or `url` to give an article link or a direct PDF link: a URL that carries a DOI is fetched through the mirrors, a `.pdf` link is downloaded directly, and any other article page has its `citation_doi` meta tag (or first DOI on the page) resolved first. ' +
	'Returns `status`: downloaded | not_found (no mirror has it) | challenge (a mirror demands a Cloudflare captcha — a plain HTTP client cannot pass it, so retry later or fetch manually) | error (network/HTTP/not-a-PDF), with `attempts` naming what each mirror did. ' +
	'Use when the user gives a DOI or a paper URL and wants the PDF, or asks to download a paywalled article. ' +
	'Saved PDFs are named from the citation metadata of the article (for example Watson (1953) Molecular structure of nucleic acids.pdf) using the configurable `fileNameTemplate`; set it to an empty string for the old DOI-based names. ' +
	'Sci-Hub is a shadow library: availability and legality vary by jurisdiction, so report the returned status rather than assuming the paper was retrieved.';

const BATCH_DESCRIPTION =
	'Download many paper PDFs in one call and save them under `scihub/` in the session workspace. Pass `dois` — a list of bare DOIs (up to 50) — and each one is resolved through the Sci-Hub mirrors exactly like `scihub_pdf` does, one after another. ' +
	'Returns `status`: downloaded (every DOI landed) | partial (some landed, some did not) | failed (none landed), plus `counts` and a `results` entry per DOI carrying that DOI\'s own status, saved path and mirror attempts. ' +
	'Use when the user hands over several DOIs at once, e.g. "把这 20 篇都下载了". For a single paper prefer `scihub_pdf`. ' +
	'Files are named from citation metadata via the configurable `fileNameTemplate` (use {n} for the batch position); set it to an empty string for the old DOI-based names. ' +
	'Sci-Hub is a shadow library: availability and legality vary by jurisdiction, so report the returned status rather than assuming the papers were retrieved.';

const LIBGEN_SEARCH_DESCRIPTION =
	'Search Library Genesis (LibGen) by keywords and return a list of matching books/papers with their MD5, title, author, year, size and file extension — no download yet. ' +
	'Use this first: LibGen is a keyword-driven catalogue with many editions and formats (pdf, epub, djvu, ...), so the user should pick the right hit before downloading. ' +
	'Pass the chosen `md5` (and optionally `extension`) to `libgen_download`. Mirrors are volatile and list is hot-reloadable from libgen-mirrors.json; if one fails the next is tried automatically. ' +
	'LibGen is a shadow library: availability and legality vary by jurisdiction, so report the returned status rather than assuming results are authoritative.';

const LIBGEN_DOWNLOAD_DESCRIPTION =
	'Download one file from Library Genesis (LibGen) by its MD5 and save it under `libgen/` in the session workspace. ' +
	'Get the MD5 from `libgen_search` first. Pass `extension` (from that search hit) so the saved file keeps its real format (pdf/epub/djvu/...); otherwise it is inferred from the response. ' +
	'Returns `status`: downloaded | not_found | challenge (captcha — retry later / fetch manually) | error, with per-mirror `attempts`. Files are named from the hit metadata via the configurable `fileNameTemplate` and are never silently overwritten. ' +
	'LibGen is a shadow library: availability and legality vary by jurisdiction, so report the returned status rather than assuming the file was retrieved.';

// ── result schemas (the enforced JSON Schema subset) ─────────────────────────

const ATTEMPTS_SCHEMA = {
	type: 'array',
	description: 'Per-mirror outcome, in the order they were tried.',
	items: {
		type: 'object',
		additionalProperties: false,
		properties: {
			mirror: { type: 'string' },
			reason: { type: 'string' },
		},
		required: ['mirror', 'reason'],
	},
};

const RESULT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean', description: 'True only when a PDF was written to disk.' },
		status: {
			type: 'string',
			enum: [STATUS_DOWNLOADED, STATUS_NOT_FOUND, STATUS_CHALLENGE, STATUS_ERROR],
			description:
				'downloaded | not_found (mirrors had no copy) | challenge (a mirror demanded a captcha) | error (network/HTTP/not-a-PDF).',
		},
		input: { type: 'string', description: 'The `doi` or `url` argument as given.' },
		doi: { type: 'string', description: 'DOI used for the lookup, when one was resolved.' },
		title: { type: 'string', description: 'Article title as the Sci-Hub page reports it.' },
		path: { type: 'string', description: 'Absolute path of the saved PDF.' },
		bytes: { type: 'integer', description: 'Size of the saved PDF.' },
		mirror: { type: 'string', description: 'The mirror that produced the PDF (absent when a URL was downloaded directly).' },
		pdfUrl: { type: 'string', description: 'The PDF URL that was downloaded.' },
		attempts: ATTEMPTS_SCHEMA,
		message: { type: 'string', description: 'Human-readable summary when nothing was downloaded.' },
	},
	required: ['ok', 'status'],
};

const BATCH_RESULT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean', description: 'True only when every DOI produced a PDF.' },
		status: {
			type: 'string',
			enum: [STATUS_DOWNLOADED, STATUS_PARTIAL, STATUS_FAILED],
			description: 'downloaded (all landed) | partial (some landed) | failed (none landed).',
		},
		counts: {
			type: 'object',
			additionalProperties: false,
			description: 'How many DOIs were asked for, landed and failed.',
			properties: {
				total: { type: 'integer' },
				downloaded: { type: 'integer' },
				failed: { type: 'integer' },
			},
			required: ['total', 'downloaded', 'failed'],
		},
		outDir: { type: 'string', description: 'Directory the PDFs were written to.' },
		results: {
			type: 'array',
			description: 'One entry per requested DOI, in the requested order.',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					doi: { type: 'string' },
					ok: { type: 'boolean' },
					status: {
						type: 'string',
						enum: [STATUS_DOWNLOADED, STATUS_NOT_FOUND, STATUS_CHALLENGE, STATUS_ERROR],
					},
					title: { type: 'string' },
					path: { type: 'string' },
					bytes: { type: 'integer' },
					mirror: { type: 'string' },
					pdfUrl: { type: 'string' },
					attempts: ATTEMPTS_SCHEMA,
					message: { type: 'string' },
				},
				required: ['doi', 'ok', 'status'],
			},
		},
	},
	required: ['ok', 'status', 'counts', 'results'],
};

const LIBGEN_HIT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		md5: { type: 'string', description: 'Pass this to libgen_download.' },
		title: { type: 'string' },
		author: { type: 'string' },
		publisher: { type: 'string' },
		year: { type: 'string' },
		language: { type: 'string' },
		pages: { type: 'string' },
		size: { type: 'string', description: 'Human-readable size as the results table shows it.' },
		extension: { type: 'string', description: 'File format, e.g. pdf / epub / djvu.' },
	},
	required: ['md5'],
};

const LIBGEN_SEARCH_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean', description: 'True when at least one mirror returned hits.' },
		status: {
			type: 'string',
			enum: ['ok', STATUS_NOT_FOUND, STATUS_CHALLENGE, STATUS_ERROR],
			description: 'ok | not_found | challenge | error.',
		},
		query: { type: 'string' },
		mirror: { type: 'string', description: 'Mirror that answered.' },
		count: { type: 'integer' },
		results: { type: 'array', items: LIBGEN_HIT_SCHEMA },
		attempts: ATTEMPTS_SCHEMA,
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'query', 'count', 'results'],
};

const LIBGEN_DOWNLOAD_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean', description: 'True only when a file was written to disk.' },
		status: {
			type: 'string',
			enum: [STATUS_DOWNLOADED, STATUS_NOT_FOUND, STATUS_CHALLENGE, STATUS_ERROR],
		},
		md5: { type: 'string' },
		path: { type: 'string', description: 'Absolute path of the saved file.' },
		bytes: { type: 'integer' },
		extension: { type: 'string' },
		mirror: { type: 'string' },
		downloadUrl: { type: 'string' },
		attempts: ATTEMPTS_SCHEMA,
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'md5'],
};

// ── Z-Library tool schemas ───────────────────────────────────────────────────
// Credentials never appear here: they are read only from process.env inside
// lib/zlib-api.mjs. The recursive test scans every schema key for credential
// names, so do not add email/password/cookie/userid/userkey properties.

const ZLIB_STATUS_SCHEMA = {
	type: 'object',
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		domain: { type: 'string' },
		loggedIn: { type: 'boolean' },
		quota: { type: 'object', properties: { limit: {}, used: {} } },
		message: { type: 'string' },
	},
	required: ['ok', 'status', 'loggedIn'],
};

const ZLIB_READ_SCHEMA = {
	type: 'object',
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		data: { type: 'object' },
		message: { type: 'string' },
	},
	required: ['ok', 'status'],
};

const ZLIB_SEARCH_SCHEMA = ZLIB_READ_SCHEMA;
const ZLIB_GET_BOOK_SCHEMA = ZLIB_READ_SCHEMA;
const ZLIB_PROFILE_SCHEMA = ZLIB_READ_SCHEMA;
const ZLIB_SAVED_SCHEMA = ZLIB_READ_SCHEMA;
const ZLIB_HISTORY_SCHEMA = ZLIB_READ_SCHEMA;
const ZLIB_DELETE_HISTORY_SCHEMA = ZLIB_READ_SCHEMA;
const ZLIB_CHECK_DOMAINS_SCHEMA = ZLIB_READ_SCHEMA;

const ZLIB_DOWNLOAD_SCHEMA = {
	type: 'object',
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		id: { type: 'string' },
		hash: { type: 'string' },
		path: { type: 'string' },
		bytes: { type: 'integer' },
		extension: { type: 'string' },
		downloadUrl: { type: 'string' },
		message: { type: 'string' },
	},
	required: ['ok', 'status'],
};

/** Small, credential-free result shape shared by the four zlib_meta_* tools. */
const META_RESULT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	properties: {
		ok: { type: 'boolean' },
		status: { type: 'string' },
		message: { type: 'string' },
		format: { type: 'string' },
		fields: { type: 'object' },
		token: { type: 'string' },
		diff: { type: 'array', items: { type: 'object' } },
		candidates: { type: 'array', items: { type: 'object' } },
		path: { type: 'string' },
	},
	required: ['ok', 'status'],
};

// ── plugin entry ────────────────────────────────────────────────────────────

export { saveZlibFile, STATUS_LABELS };

export function apply(ctx, rawConfig) {
	const pluginConfig = resolveConfig(rawConfig, CONFIG_DEFAULTS);
	setProxy(pluginConfig.proxy);

	ctx.tools.register({
		name: 'scihub_pdf',
		description: DESCRIPTION,
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				doi: {
					type: 'string',
					description:
						'DOI of the article, bare (`10.1038/nature12373`) or as a URL (`https://doi.org/10.1038/nature12373`). Use this or `url`, not both.',
				},
				url: {
					type: 'string',
					description:
						'Article page URL (`https://www.nature.com/articles/s41586-020-2649-2`), a publisher DOI link (`https://link.springer.com/article/10.1007/...`), or a direct PDF link (`https://host/paper.pdf`). A URL with no DOI in it costs one extra page fetch to find one. Use this or `doi`, not both.',
				},
			},
		},
		output: {
			schema: RESULT_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
		},
		timeoutMs: 180000,
		isConcurrencySafe: () => true,
		presentCall: (args) => ({
			card: 'generic',
			title: `Sci-Hub · ${firstString(args, 'doi') || firstString(args, 'url') || '…'}`,
			kind: 'fetch',
			rawInput: args,
		}),
		async execute(args, exec) {
			const doiArg = firstString(args, 'doi');
			const urlArg = firstString(args, 'url');
			if (doiArg && urlArg) throw new Error('Provide `doi` or `url`, not both.');
			if (!doiArg && !urlArg) {
				throw new Error('Provide `doi` (e.g. 10.1038/nature12373) or `url` (an article link or a direct PDF link).');
			}

			const input = doiArg || urlArg;
			const signal = exec && exec.signal;
			const outDir = await resolveOutDir(ctx, exec);

			let doi;
			if (doiArg) {
				doi = normalizeDoi(doiArg);
			} else {
				const target = parseHttpUrl(urlArg);
				doi = extractDoi(decodeSafe(target.pathname + target.search));
				// A `.pdf` link is downloaded as-is. Paywalled publisher PDF
				// endpoints answer with HTML or 403, so carry on to the mirrors
				// when the link also names a DOI.
				if (/\.pdf$/i.test(target.pathname)) {
					const direct = await downloadPdf(target, outDir, signal, input, doi, pluginConfig);
					if (direct.ok || !doi) return direct;
				}
				// An article page with no DOI in its URL: read one out of the markup.
				if (!doi) doi = await doiFromPage(target.href, signal);
			}

			return fetchFromMirrors(doi, outDir, signal, input, pluginConfig);
		},
	});

	ctx.tools.register({
		name: 'scihub_batch',
		description: BATCH_DESCRIPTION,
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				dois: {
					type: 'array',
					description: `Bare DOIs to download, e.g. ["10.1038/nature12373", "10.1126/science.169.3946.635"]. Up to ${MAX_BATCH} entries.`,
					items: { type: 'string' },
					minItems: 1,
					maxItems: MAX_BATCH,
				},
			},
			required: ['dois'],
		},
		output: {
			schema: BATCH_RESULT_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderBatch(value) }],
		},
		timeoutMs: 600000,
		// Batch mode already talks to the mirrors back to back; running two of
		// them at once only adds pressure.
		isConcurrencySafe: () => false,
		presentCall: (args) => ({
			card: 'generic',
			title: `Sci-Hub 批量 · ${Array.isArray(args && args.dois) ? args.dois.length : 0} 篇`,
			kind: 'fetch',
			rawInput: args,
		}),
		async execute(args, exec) {
			const raw = args && Array.isArray(args.dois) ? args.dois : [];
			if (!raw.length) throw new Error('Provide `dois` — a list of DOIs such as ["10.1038/nature12373"].');
			if (raw.length > MAX_BATCH) {
				throw new Error(`Too many DOIs: ${raw.length}. At most ${MAX_BATCH} per call.`);
			}

			const signal = exec && exec.signal;
			const outDir = await resolveOutDir(ctx, exec);
			const items = [];
			for (const entry of raw) {
				const text = typeof entry === 'string' ? entry.trim() : '';
				if (text) items.push(text);
			}
			const total = items.length;
			const slots = new Array(total);
			// A mirror that is unreachable for one paper is unreachable for the
			// rest of the batch. Sharing this set caps transport-level timeouts at
			// one probe per worker rather than one per paper (50 papers, 4 workers:
			// at most 4 dead probes instead of 50). The first round races - each
			// worker probes before any set is populated - but every paper after
			// that skips. A 404 / "no PDF link" is paper-specific, never skipped.
			const deadMirrors = new Set();
			let cursor = 0;

			const worker = async () => {
				for (;;) {
					const i = cursor;
					cursor += 1;
					if (i >= total) return;
					const text = items[i];
					let result;
					try {
						const doi = normalizeDoi(text);
						result = await fetchFromMirrors(doi, outDir, signal, text, pluginConfig, {
							index: i + 1,
							total,
							deadMirrors,
						});
					} catch (error) {
						result = {
							ok: false,
							status: STATUS_ERROR,
							doi: text,
							message: errorMessage(error),
						};
					}
					slots[i] = {
						doi: result.doi || text,
						ok: result.ok === true,
						status: result.status,
						...(result.title ? { title: result.title } : {}),
						...(result.path ? { path: result.path } : {}),
						...(typeof result.bytes === 'number' ? { bytes: result.bytes } : {}),
						...(result.mirror ? { mirror: result.mirror } : {}),
						...(result.pdfUrl ? { pdfUrl: result.pdfUrl } : {}),
						...(result.attempts ? { attempts: result.attempts } : {}),
						...(result.message ? { message: result.message } : {}),
					};
				}
			};
			// Bounded: each in-flight response can buffer up to MAX_BYTES
			// (150 MB), so a small pool is the honest trade-off for speed.
			const workers = Math.min(BATCH_CONCURRENCY, total);
			await Promise.all(Array.from({ length: workers }, worker));
			const results = slots;
			let downloaded = 0;
			for (const result of results) if (result.ok) downloaded += 1;
			const failed = total - downloaded;
			const status = downloaded === 0 ? STATUS_FAILED : downloaded === total ? STATUS_DOWNLOADED : STATUS_PARTIAL;
			return {
				ok: downloaded === total,
				status,
				counts: { total, downloaded, failed },
				outDir: join(outDir, 'scihub'),
				results,
			};
		},
	});

	registerLibgenTools(ctx, pluginConfig);
	registerZlibTools(ctx, pluginConfig);
	registerMetaTools(ctx);
	registerRefreshTool(ctx, pluginConfig);
}

/** 注册镜像自愈工具：撞 captcha / 镜像失效时重测并写回可用镜像列表。 */
function registerRefreshTool(ctx, pluginConfig) {
	ctx.tools.register({
		name: 'scihub_refresh_mirrors',
		description:
			'重测所有 Sci-Hub 候选镜像，只保留能真正下载到 PDF 的，按速度排序写回镜像列表（立即生效、无需重启 DSH）。当下载报「镜像要求人机验证(challenge)」或「所有镜像都失败」时调用本工具自愈。参数 doi 可选，用一个你知道存在的文献 DOI 来探测，默认 10.1038/nature12373。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				doi: {
					type: 'string',
					description: '用于探测的文献 DOI（选一个通常能下到的）。默认 10.1038/nature12373。',
				},
			},
		},
		output: {
			schema: {
				type: 'object',
				properties: {
					ok: { type: 'boolean' },
					message: { type: 'string' },
					updatedAt: { type: 'string' },
					before: { type: 'array', items: { type: 'string' } },
					after: { type: 'array', items: { type: 'string' } },
				},
				required: ['ok', 'message'],
			},
			render: (_args, value) => [{ type: 'text', text: renderRefresh(value) }],
		},
		timeoutMs: 300000,
		isConcurrencySafe: () => false,
		presentCall: () => ({ card: 'generic', title: 'Sci-Hub · 重测镜像', kind: 'fetch' }),
		async execute(args, exec) {
			const doi = firstString(args, 'doi') || undefined;
			const opts = {};
			if (doi) opts.doi = doi;
			if (exec && exec.signal) opts.signal = exec.signal;
			const result = await refreshMirrors(opts);
			// 只回人类关心的字段，避免把 24 条候选尝试全塞进模型输出。
			return {
				ok: result.ok,
				message: result.message,
				updatedAt: result.updatedAt,
				before: result.before,
				after: result.after,
			};
		},
	});
}

/**
 * Register the nine Z-Library tools. Credentials stay in process.env and are
 * consumed only inside lib/zlib-api.mjs — never exposed as tool parameters.
 */
function registerZlibTools(ctx, pluginConfig) {
	const read = (name, description, parameters, fn, render) => {
		ctx.tools.register({
			name,
			description,
			parameters,
			output: {
				schema: ZLIB_READ_SCHEMA,
				render: (_args, value) => [{ type: 'text', text: render(value) }],
			},
			timeoutMs: 180000,
			isConcurrencySafe: () => true,
			presentCall: (args) => ({
				card: 'generic',
				title: `Z-Library · ${name}`,
				kind: 'fetch',
				rawInput: args,
			}),
			async execute(args) {
				return fn(args);
			},
		});
	};

	ctx.tools.register({
		name: 'zlib_status',
		description: '查询 Z-Library 登录状态与今日下载配额（凭证只从环境变量读取，无需在参数里传递）。',
		parameters: { type: 'object', additionalProperties: false, properties: {} },
		output: {
			schema: ZLIB_STATUS_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderZlibStatus(value) }],
		},
		timeoutMs: 180000,
		isConcurrencySafe: () => true,
		presentCall: () => ({ card: 'generic', title: 'Z-Library · 状态', kind: 'fetch' }),
		async execute() {
			return zlibStatus();
		},
	});

	read(
		'zlib_search',
		'按关键词搜索 Z-Library 图书。返回条目含 id 与 hash，可交给 zlib_get_book 查看详情或 zlib_download 下载。',
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				query: { type: 'string', description: '搜索关键词：书名、作者、ISBN 或 DOI，例如 "Deep Learning Goodfellow"。' },
				page: { type: 'integer', description: '页码，从 1 开始。' },
				limit: { type: 'integer', description: '每页结果数（1-100）。' },
				yearFrom: { type: 'string' },
				yearTo: { type: 'string' },
				languages: { type: 'array', items: { type: 'string' }, description: '语言过滤，例如 ["Chinese", "English"]。' },
				extensions: { type: 'array', items: { type: 'string' }, description: '格式过滤，例如 ["pdf", "epub"]。' },
				order: { type: 'string', description: '排序方式。' },
			},
			required: ['query'],
		},
		(args) => zlibSearch(args),
		renderZlibRead,
	);

	read(
		'zlib_get_book',
		'按 id 与 hash 获取 Z-Library 图书详情（从 zlib_search 结果里取）。',
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				id: { type: 'string', description: '图书 id。' },
				hash: { type: 'string', description: '图书哈希。' },
			},
			required: ['id', 'hash'],
		},
		(args) => zlibGetBook({ id: firstString(args, 'id'), hash: firstString(args, 'hash') }),
		renderZlibRead,
	);

	ctx.tools.register({
		name: 'zlib_download',
		description: '按 id 与 hash 从 Z-Library 下载图书并保存到本地 zlib/ 目录。凭证只从环境变量读取。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				id: { type: 'string', description: '图书 id。' },
				hash: { type: 'string', description: '图书哈希。' },
				title: { type: 'string', description: '书名，用于生成可读的文件名。' },
				author: { type: 'string', description: '作者，用于生成文件名。' },
				year: { type: 'string', description: '出版年份，用于生成文件名。' },
			},
			required: ['id', 'hash'],
		},
		output: {
			schema: ZLIB_DOWNLOAD_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderZlibDownload(value) }],
		},
		timeoutMs: 300000,
		isConcurrencySafe: () => false,
		presentCall: (args) => ({
			card: 'generic',
			title: `Z-Library · 下载 · ${firstString(args, 'title') || firstString(args, 'id') || '…'}`,
			kind: 'fetch',
			rawInput: args,
		}),
		async execute(args, exec) {
			const id = firstString(args, 'id');
			const hash = firstString(args, 'hash');
			const meta = {
				title: firstString(args, 'title'),
				author: firstString(args, 'author'),
				year: firstString(args, 'year'),
			};
			const result = await zlibDownload({ id, hash, meta, pluginConfig });
			if (!result.ok) {
				return {
					ok: false,
					status: result.status,
					id,
					hash,
					message: result.message,
				};
			}
			const outDir = await resolveOutDir(ctx, exec);
			const saved = await saveZlibFile(outDir, result.fileNameHint, result.body);
			return {
				ok: true,
				status: STATUS_DOWNLOADED,
				id,
				hash,
				path: saved.path,
				bytes: saved.bytes,
				extension: downloadExtension(result.headers, result.fileNameHint, result.body),
				downloadUrl: result.downloadUrl,
				message: '文件已下载并保存到本地。',
			};
		},
	});

	read(
		'zlib_profile',
		'查看 Z-Library 账户信息与下载配额。',
		{ type: 'object', additionalProperties: false, properties: {} },
		() => zlibProfile(),
		renderZlibRead,
	);

	read(
		'zlib_saved',
		'查看 Z-Library 收藏列表。',
		{
			type: 'object',
			additionalProperties: false,
			properties: { page: { type: 'integer', description: '页码，从 1 开始。' } },
		},
		(args) => zlibSaved({ page: args && args.page }),
		renderZlibRead,
	);

	read(
		'zlib_history',
		'查看 Z-Library 下载历史。',
		{
			type: 'object',
			additionalProperties: false,
			properties: { page: { type: 'integer', description: '页码，从 1 开始。' } },
		},
		(args) => zlibHistory({ page: args && args.page }),
		renderZlibRead,
	);

	read(
		'zlib_check_domains',
		'探测 Z-Library 候选域名是否可达，无需登录凭证。',
		{ type: 'object', additionalProperties: false, properties: {} },
		() => zlibCheckDomains(),
		renderZlibRead,
	);

	read(
		'zlib_delete_history',
		'按记录 id 从 Z-Library 下载历史中删除一条记录。',
		{
			type: 'object',
			additionalProperties: false,
			properties: { id: { type: 'string', description: '要删除的历史记录 id。' } },
			required: ['id'],
		},
		(args) => zlibDeleteHistory({ id: firstString(args, 'id') }),
		renderZlibRead,
	);
}

/**
 * Register the four book-metadata tools (v0.6.1 Task 5). Parameters carry only
 * paths / titles / fields / an opaque preview token — never credentials. Online
 * lookup is delegated to metasource.mjs, which owns every environment hook.
 */
function registerMetaTools(ctx) {
	const read = (name, description, parameters, fn, render) => {
		ctx.tools.register({
			name,
			description,
			parameters,
			output: {
				schema: META_RESULT_SCHEMA,
				render: (_args, value) => [{ type: 'text', text: render(value) }],
			},
			timeoutMs: 180000,
			isConcurrencySafe: () => true,
			presentCall: (args) => ({
				card: 'generic',
				title: `元数据 · ${name}`,
				kind: 'fetch',
				rawInput: args,
			}),
			async execute(args) {
				return fn(args);
			},
		});
	};

	read(
		'zlib_meta_read',
		'读取本地 EPUB/PDF 书籍的元数据（书名、作者、语言、出版社等）。按文件内容识别格式，不依赖扩展名。传本地文件路径 path。',
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				path: { type: 'string', description: '本地 EPUB 或 PDF 文件路径。' },
			},
			required: ['path'],
		},
		(args) => metaRead(firstString(args, 'path')),
		renderMetaRead,
	);

	read(
		'zlib_meta_lookup',
		'按书名、作者或 ISBN 联网检索书籍元数据（Open Library 与 Google Books），返回候选列表供挑选。三项至少给一项；不传任何凭据。',
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				title: { type: 'string', description: '书名。' },
				author: { type: 'string', description: '作者。' },
				isbn: { type: 'string', description: 'ISBN。' },
			},
		},
		(args) => lookupMetadata({
			title: firstString(args, 'title'),
			author: firstString(args, 'author'),
			isbn: firstString(args, 'isbn'),
		}),
		renderMetaLookup,
	);

	read(
		'zlib_meta_preview',
		'预览元数据改动：计算字段差异并返回一个一次性令牌，不写入磁盘。拿到令牌后用 zlib_meta_commit 提交。传 path、要改的 fields（对象）和是否按新元数据重命名 rename。',
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				path: { type: 'string', description: '本地 EPUB 或 PDF 文件路径。' },
				fields: { type: 'object', description: '要写入的元数据字段，例如 {"title":"新书名","authors":["作者"]}。' },
				rename: { type: 'boolean', description: '提交时是否按新元数据重命名文件。' },
			},
			required: ['path'],
		},
		(args) => metaPreview(
			firstString(args, 'path'),
			args && args.fields && typeof args.fields === 'object' ? args.fields : {},
			{ rename: Boolean(args && args.rename) },
		),
		renderMetaPreview,
	);

	read(
		'zlib_meta_commit',
		'提交一次预览过的元数据改动。只接受 zlib_meta_preview 返回的一次性令牌 token；令牌过期、已用或路径已失效都会被拒绝，且不会写入磁盘。',
		{
			type: 'object',
			additionalProperties: false,
			properties: {
				token: { type: 'string', description: 'zlib_meta_preview 返回的一次性预览令牌。' },
			},
			required: ['token'],
		},
		(args) => metaCommit(firstString(args, 'token')),
		renderMetaCommit,
	);
}

function metaFailure(value, fallback) {
	const label = STATUS_LABELS[value.status] || value.status || fallback || '未知状态';
	const lines = [`元数据操作失败 — ${label}`];
	if (value.message) lines.push(value.message);
	return lines.join('\n');
}

function renderMetaRead(value) {
	if (!value.ok) return metaFailure(value, '读取失败');
	const fields = value.fields && typeof value.fields === 'object' ? value.fields : {};
	const title = fields.title ? String(fields.title) : '（无书名）';
	const lines = [`已读取《${title}》的元数据（格式：${value.format || '未知'}）。`];
	if (Array.isArray(fields.authors) && fields.authors.length) {
		lines.push(`作者：${fields.authors.map((a) => String(a)).join('、')}`);
	}
	if (fields.language) lines.push(`语言：${String(fields.language)}`);
	if (fields.publisher) lines.push(`出版社：${String(fields.publisher)}`);
	if (fields.date) lines.push(`日期：${String(fields.date)}`);
	if (fields.isbn) lines.push(`ISBN：${String(fields.isbn)}`);
	return lines.join('\n');
}

function renderMetaLookup(value) {
	if (!value.ok) return metaFailure(value, '检索失败');
	const candidates = Array.isArray(value.candidates) ? value.candidates : [];
	if (!candidates.length) return '没有找到匹配的书籍元数据。';
	const lines = [`找到 ${candidates.length} 条候选元数据：`];
	candidates.slice(0, 5).forEach((candidate, index) => {
		const source = candidate && typeof candidate === 'object' ? candidate : {};
		const fields = source.fields && typeof source.fields === 'object' ? source.fields : source;
		const title = fields.title ? String(fields.title) : '（无书名）';
		const authors = Array.isArray(fields.authors) && fields.authors.length
			? fields.authors.map((a) => String(a)).join('、')
			: '';
		lines.push(`${index + 1}. 《${title}》${authors ? ` — ${authors}` : ''}（来源：${String(source.source || '未知')}）`);
	});
	return lines.join('\n');
}

function renderMetaPreview(value) {
	if (!value.ok) return metaFailure(value, '预览失败');
	const diff = Array.isArray(value.diff) ? value.diff : [];
	const lines = [`预览完成：共 ${diff.length} 处字段改动，尚未写入磁盘。`];
	for (const entry of diff) {
		const d = entry && typeof entry === 'object' ? entry : {};
		lines.push(`· ${String(d.field || '字段')}：「${String(d.oldValue ?? '')}」→「${String(d.newValue ?? '')}」`);
	}
	if (value.token) lines.push(`预览令牌：${String(value.token)}（提交时传入 zlib_meta_commit，仅一次有效）。`);
	return lines.join('\n');
}

function renderMetaCommit(value) {
	if (!value.ok) return metaFailure(value, '提交失败');
	return [`元数据已提交并写入文件：${value.path || '（路径未知）'}`, value.message || '完成。'].join('\n');
}

function renderZlibStatus(value) {
	const label = STATUS_LABELS[value.status] || value.status || '未知状态';
	const lines = [value.ok ? 'Z-Library 状态正常' : `Z-Library 状态异常 — ${label}`];
	if (value.domain) lines.push(`域名: ${value.domain}`);
	if (typeof value.loggedIn === 'boolean') lines.push(value.loggedIn ? '已登录' : '未登录');
	if (value.quota && typeof value.quota === 'object') {
		const { limit, used } = value.quota;
		if (limit !== undefined && limit !== null) lines.push(`下载配额: ${used ?? '?'} / ${limit}`);
	}
	if (value.message) lines.push(value.message);
	return lines.join('\n');
}

function renderZlibRead(value) {
	if (!value.ok) {
		const label = STATUS_LABELS[value.status] || value.status || '未知状态';
		const lines = [`Z-Library 操作失败 — ${label}`];
		if (value.message) lines.push(value.message);
		return lines.join('\n');
	}
	const lines = [value.message || 'Z-Library 操作成功。'];
	const data = value.data;
	if (data && typeof data === 'object') {
		if (Array.isArray(data.books)) lines.push(`共 ${data.books.length} 条记录。`);
		if (Array.isArray(data.domains)) {
			const good = data.domains.filter((d) => d.reachable).length;
			lines.push(`已探测 ${data.domains.length} 个域名，${good} 个可达。`);
		}
	}
	return lines.join('\n');
}

function renderZlibDownload(value) {
	if (!value.ok) {
		const label = STATUS_LABELS[value.status] || value.status || '未知状态';
		const lines = [`下载失败 — ${label}`];
		if (value.message) lines.push(value.message);
		return lines.join('\n');
	}
	return [
		`已下载并保存图书 ${value.id || ''}${value.hash ? `（${value.hash}）` : ''}`,
		`保存位置: ${value.path}`,
		`文件大小: ${formatBytes(value.bytes)}`,
	].join('\n');
}

function renderRefresh(value) {
	const lines = [value.message];
	if (value.before && value.before.length) lines.push(`原列表: ${value.before.join(', ')}`);
	if (value.after && value.after.length) lines.push(`现列表: ${value.after.join(', ')}`);
	return lines.join('\n');
}

/** LibGen tools: keyword search → pick a hit → download by MD5. */
function registerLibgenTools(ctx, pluginConfig) {
	ctx.tools.register({
		name: 'libgen_search',
		description: LIBGEN_SEARCH_DESCRIPTION,
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				query: {
					type: 'string',
					description: 'Keywords to look for — book/paper title, author, ISBN or DOI, e.g. "Deep Learning Goodfellow".',
				},
				limit: {
					type: 'integer',
					description: 'Max hits to return (1-100); the mirror is asked for 25/50/100 rows accordingly. Default 25.',
				},
			},
			required: ['query'],
		},
		output: {
			schema: LIBGEN_SEARCH_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderLibgenSearch(value) }],
		},
		timeoutMs: 180000,
		isConcurrencySafe: () => true,
		presentCall: (args) => ({
			card: 'generic',
			title: `LibGen 检索 · ${firstString(args, 'query') || '…'}`,
			kind: 'fetch',
			rawInput: args,
		}),
		async execute(args, exec) {
			const query = firstString(args, 'query');
			if (!query) throw new Error('Provide `query` — keywords such as "Deep Learning Goodfellow".');
			const wanted = args && Number.isInteger(args.limit) ? args.limit : 25;
			const limit = Math.min(100, Math.max(1, wanted));
			return libgenSearch(query, { mirrors: resolveLibgenMirrors(pluginConfig), limit, signal: exec && exec.signal });
		},
	});

	ctx.tools.register({
		name: 'libgen_download',
		description: LIBGEN_DOWNLOAD_DESCRIPTION,
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				md5: { type: 'string', description: 'The 32-character MD5 from a libgen_search hit.' },
				extension: { type: 'string', description: 'File format from that hit (pdf/epub/djvu/...) so the saved file keeps it.' },
				title: { type: 'string', description: 'Title from the hit — used to build a human-readable file name.' },
				author: { type: 'string', description: 'Author(s) from the hit.' },
				publisher: { type: 'string' },
				year: { type: 'string' },
				language: { type: 'string' },
				pages: { type: 'string' },
				size: { type: 'string' },
			},
			required: ['md5'],
		},
		output: {
			schema: LIBGEN_DOWNLOAD_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: renderLibgenDownload(value) }],
		},
		timeoutMs: 300000,
		isConcurrencySafe: () => true,
		presentCall: (args) => ({
			card: 'generic',
			title: `LibGen 下载 · ${firstString(args, 'md5') || '…'}`,
			kind: 'fetch',
			rawInput: args,
		}),
		async execute(args, exec) {
			const md5 = firstString(args, 'md5').toLowerCase();
			if (!/^[a-f0-9]{32}$/.test(md5)) throw new Error('Provide a 32-character `md5` from libgen_search.');
			const mirrors = resolveLibgenMirrors(pluginConfig);
			const result = await libgenDownload(md5, { mirrors, signal: exec && exec.signal });
			if (!result.ok) return result;

			const hit = args || {};
			const author = firstString(hit, 'author');
			const authors = author ? author.split(/[,;]/).map((s) => s.trim()).filter(Boolean) : [];
			const firstAuthor = authors.length ? authors[0].split(' ').filter(Boolean).pop() : '';
			const extension = downloadExtension(result.headers, firstString(hit, 'extension'), result.body);
			const stem = buildFileNameStem(pluginConfig, {
				title: firstString(hit, 'title'),
				year: firstString(hit, 'year'),
				authors,
				firstAuthor,
				doi: '',
				inputStem: md5,
			});
			const outDir = await resolveOutDir(ctx, exec);
			const saved = await saveLibgenFile(outDir, `${stem}.${extension}`, result.body);
			return {
				ok: true,
				status: STATUS_DOWNLOADED,
				md5,
				path: saved.path,
				bytes: saved.bytes,
				extension,
				mirror: result.mirror,
				downloadUrl: result.downloadUrl,
				attempts: result.attempts,
			};
		},
	});
}

// ── download paths ──────────────────────────────────────────────────────────

/** Walk the mirrors: article page → embedded PDF link → download. */
async function fetchFromMirrors(doi, outDir, signal, input, pluginConfig, position) {
	const attempts = [];
	const deadMirrors = position && position.deadMirrors;
	for (const mirror of orderMirrors(resolveMirrors(pluginConfig))) {
		if (deadMirrors && deadMirrors.has(mirror)) {
			attempts.push({ mirror, reason: 'skipped: mirror was unreachable earlier in this batch' });
			continue;
		}
		const pageUrl = `${mirror}/${doi}`;
		let page;
		try {
			page = await httpGet(pageUrl, {
				accept: 'text/html,application/xhtml+xml,*/*',
				timeoutMs: PAGE_TIMEOUT_MS,
				signal,
			});
		} catch (error) {
			attempts.push({ mirror, reason: `network: ${errorMessage(error)}` });
			if (deadMirrors) deadMirrors.add(mirror);
			continue;
		}
		if (page.status >= 400) {
			attempts.push({ mirror, reason: `HTTP ${page.status}` });
			if (deadMirrors && page.status >= 500) deadMirrors.add(mirror);
			continue;
		}
		const html = page.body.toString('utf8');
		const pdfUrl = findPdfUrl(html, page.url);
		if (!pdfUrl) {
			attempts.push({
				mirror,
				reason: isChallenge(html) ? 'captcha / verification page' : 'no PDF link (article not found)',
			});
			continue;
		}

		let pdf;
		try {
			pdf = await httpGet(pdfUrl, {
				referer: pageUrl,
				accept: 'application/pdf,*/*',
				timeoutMs: PDF_TIMEOUT_MS,
				signal,
			});
		} catch (error) {
			attempts.push({ mirror, reason: `PDF download: ${errorMessage(error)}` });
			continue;
		}
		if (!isPdf(pdf.body)) {
			attempts.push({ mirror, reason: notPdfReason(pdf) });
			continue;
		}
		const truncated = truncationReason(pdf);
		if (truncated) {
			attempts.push({ mirror, reason: `PDF ${truncated}` });
			continue;
		}

		const citation = parseCitation(html, doi);
		const fileName = buildPdfFileName(pluginConfig, {
			...citation,
			inputStem: doi,
			index: position ? position.index : '',
			total: position ? position.total : '',
		});
		const result = await savePdf(outDir, fileName, pdf.body);
		rememberMirror(mirror);
		result.doi = doi;
		result.mirror = mirror;
		result.pdfUrl = pdfUrl;
		if (citation.title) result.title = citation.title;
		return withInput(result, input);
	}
	return withInput(failedResult(doi, attempts), input);
}

/** Download a URL the user gave directly (no mirror, no DOI lookup). */
async function downloadPdf(target, outDir, signal, input, doi, pluginConfig) {
	let pdf;
	try {
		pdf = await httpGet(target.href, { accept: 'application/pdf,*/*', timeoutMs: PDF_TIMEOUT_MS, signal });
	} catch (error) {
		return withInput(
			{ ok: false, status: STATUS_ERROR, message: `下载失败: ${errorMessage(error)}`, pdfUrl: target.href },
			input
		);
	}
	if (!isPdf(pdf.body)) {
		return withInput(
			{
				ok: false,
				status: STATUS_ERROR,
				message: `该 URL 返回的不是 PDF — ${notPdfReason(pdf)}。如果这是文章页而不是 PDF 链接,请把页面 URL 交给 url,或直接传 DOI。`,
				pdfUrl: target.href,
			},
			input
		);
	}
	const truncated = truncationReason(pdf);
	if (truncated) {
		return withInput(
			{ ok: false, status: STATUS_ERROR, message: `下载被截断: ${truncated}。请重试。`, pdfUrl: target.href },
			input
		);
	}
	const stem = decodeSafe(target.pathname.split('/').pop() || '').replace(/\.pdf$/i, '');
	const fileName = buildPdfFileName(pluginConfig, {
		doi: doi || '',
		title: stem,
		inputStem: stem,
	});
	const result = await savePdf(outDir, fileName, pdf.body);
	result.pdfUrl = target.href;
	if (doi) result.doi = doi;
	return withInput(result, input);
}

async function savePdf(outDir, fileName, body) {
	const dir = join(outDir, 'scihub');
	await mkdir(dir, { recursive: true });
	const path = await writeUniqueFile(dir, fileName, body);
	return { ok: true, status: STATUS_DOWNLOADED, path, bytes: body.length };
}

async function saveLibgenFile(outDir, fileName, body) {
	const dir = join(outDir, 'libgen');
	await mkdir(dir, { recursive: true });
	const path = await writeUniqueFile(dir, fileName, body);
	return { ok: true, status: STATUS_DOWNLOADED, path, bytes: body.length };
}

async function saveZlibFile(outDir, fileName, body) {
	const dir = join(outDir, 'zlib');
	await mkdir(dir, { recursive: true });
	const path = await writeUniqueFile(dir, fileName, body);
	return { ok: true, status: STATUS_DOWNLOADED, path, bytes: body.length };
}

/**
 * Atomically publish a fully written temp file at `target` without ever
 * overwriting an existing name. A hard link is the fast path; on filesystems
 * that refuse hard links (FAT32/exFAT/SMB/cloud-sync dirs surface
 * EPERM/ENOTSUP/EXDEV/EMLINK) the same create-if-absent guarantee comes from
 * copyFile with COPYFILE_EXCL. EEXIST and every other error propagate
 * unchanged, so writeUniqueFile keeps its reuse/(2)-suffix logic.
 */
export async function publishTemp(tmp, target, { linkImpl = link, copyImpl = copyFile } = {}) {
	try {
		await linkImpl(tmp, target);
	} catch (error) {
		if (!['EPERM', 'ENOTSUP', 'EXDEV', 'EMLINK'].includes(error.code)) throw error;
		await copyImpl(tmp, target, constants.COPYFILE_EXCL);
	}
}

/**
 * Never silently overwrite a file already on disk. The bytes are written once to
 * a private temp file, then published with a hard link (`link`), which is an
 * atomic "create if absent" — two concurrent downloads cannot race into the
 * same name (scihub_pdf declares isConcurrencySafe), and no reader ever sees a
 * half-written file at a public name. An existing file with the same bytes is
 * reused (re-running a batch is idempotent); a different one gets a (2), (3) ...
 * suffix so both papers survive.
 *
 * A hard link, not `rename`, is deliberate: on Windows a `rename` over an
 * existing target fails with EPERM when another task happens to hold that
 * target open — exactly what the collision check below does when two downloads
 * land on the same name. `link` needs no placeholder window at all.
 */
async function writeUniqueFile(dir, fileName, body) {
	const match = /^(.*?)(\.[a-z0-9]{1,8})$/i.exec(fileName);
	const stem = match ? match[1] : fileName;
	const ext = match ? match[2] : '';
	const tmp = join(dir, `.${stem}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
	try {
		const th = await open(tmp, 'wx');
		try {
			await th.writeFile(body);
		} finally {
			await th.close();
		}

		for (let n = 1; n <= 999; n += 1) {
			const path = join(dir, n === 1 ? `${stem}${ext}` : `${stem} (${n})${ext}`);
			try {
				// Atomic publish: fails with EEXIST if the name is already taken, and
				// never overwrites. `path` is fully written the instant it appears.
				await publishTemp(tmp, path);
				return path;
			} catch (error) {
				if (error.code !== 'EEXIST') throw error;
				// Another download owns this name. Never overwrite: reuse it when the
				// bytes match, otherwise try the next suffix. Size check first, so a
				// different (up to 150 MB) paper is rejected without reading it whole.
				if (await sameBytes(path, body)) return path;
			}
		}
		throw new Error(`no free file name for ${stem}${ext} after 999 collisions`);
	} finally {
		// On success `path` is the surviving link; on failure/reuse our copy is
		// discarded. Best-effort: unlinking one hard link leaves the other intact.
		await unlink(tmp).catch(() => {});
	}
}

/**
 * Byte-for-byte comparison that first rejects on size and then reads in bounded
 * chunks, so an existing PDF is never slurped whole into memory (MAX_BYTES is
 * 150 MB). Bounded and side-effect free: an unreadable/vanished file is simply
 * treated as "not the same", which makes the caller take the next suffix.
 */
async function sameBytes(path, body) {
	let handle;
	try {
		handle = await open(path, 'r');
	} catch {
		return false;
	}
	try {
		if ((await handle.stat()).size !== body.length) return false;
		const chunk = Buffer.allocUnsafe(64 * 1024);
		for (let offset = 0; offset < body.length; offset += chunk.length) {
			const len = Math.min(chunk.length, body.length - offset);
			const { bytesRead } = await handle.read(chunk, 0, len, offset);
			if (bytesRead !== len) return false;
			if (!body.subarray(offset, offset + len).equals(chunk.subarray(0, len))) return false;
		}
		return true;
	} catch {
		return false;
	} finally {
		await handle.close().catch(() => {});
	}
}

function withInput(result, input) {
	return { ...result, input };
}

// ── result rendering (model-facing text) ────────────────────────────────────

function renderLibgenSearch(value) {
	if (value.ok && value.results && value.results.length) {
		const lines = [`LibGen 检索「${value.query}」— ${value.count} 条 (${value.mirror}):`];
		value.results.forEach((r, i) => {
			const meta = [r.extension || '?', r.author || '?', r.year ? `(${r.year})` : '', r.size || ''].filter(Boolean).join(' · ');
			lines.push(`${i + 1}. ${r.title || '(无标题)'} — ${meta}`);
			lines.push(`   md5: ${r.md5}`);
		});
		lines.push('', '把选中条目的 md5 与 extension 交给 libgen_download 下载。');
		return lines.join('\n');
	}
	const lines = [`LibGen 检索「${value.query}」失败 — ${STATUS_LABELS[value.status] || value.status}`, value.message];
	if (value.attempts && value.attempts.length) {
		lines.push('', '镜像尝试:');
		for (const a of value.attempts) lines.push(`- ${a.mirror}: ${a.reason}`);
	}
	return lines.join('\n');
}

function renderLibgenDownload(value) {
	if (value.ok) {
		return `已下载 ${value.md5}\n保存: ${value.path} (${formatBytes(value.bytes)}, .${value.extension})\n来源: ${value.mirror}\n链接: ${value.downloadUrl}`;
	}
	const lines = [`未能下载 ${value.md5} — ${STATUS_LABELS[value.status] || value.status}`, value.message];
	if (value.attempts && value.attempts.length) {
		lines.push('', '镜像尝试:');
		for (const a of value.attempts) lines.push(`- ${a.mirror}: ${a.reason}`);
	}
	return lines.join('\n');
}

function renderResult(value) {
	if (value.ok) {
		const head = value.doi ? `已下载 ${value.doi}` : '已下载';
		const title = value.title ? `\n标题: ${value.title}` : '';
		const origin = value.mirror ? `\n来源: ${value.mirror}\nPDF: ${value.pdfUrl}` : `\n来源: ${value.pdfUrl}`;
		return `${head}${title}\n保存: ${value.path} (${formatBytes(value.bytes)})${origin}`;
	}
	const target = value.doi || value.input || value.pdfUrl || '';
	const lines = [`未能下载 ${target} — ${STATUS_LABELS[value.status] || value.status}`];
	lines.push(value.message);
	if (value.attempts && value.attempts.length > 0) {
		lines.push('');
		lines.push('镜像尝试:');
		for (const a of value.attempts) lines.push(`- ${a.mirror}: ${a.reason}`);
	}
	if (value.status === STATUS_CHALLENGE) {
		lines.push('');
		lines.push('某个镜像要求人机验证(Cloudflare Turnstile)。纯 HTTP 客户端过不去——可以调用 scihub_refresh_mirrors 工具重测并切换到当前可用的镜像,或在浏览器里手动下载。');
	}
	return lines.join('\n');
}

function renderBatch(value) {
	const { total = 0, downloaded = 0, failed = 0 } = value.counts || {};
	const lines = [`批量下载: ${downloaded}/${total} 成功, ${failed} 失败`];
	if (value.outDir) lines.push(`目录: ${value.outDir}`);
	if (value.results && value.results.length) {
		lines.push('');
		for (const item of value.results) {
			if (item.ok) {
				lines.push(
					`✓ ${item.doi} — ${formatBytes(item.bytes)}${item.path ? ` → ${item.path}` : ''}${item.mirror ? ` (${item.mirror})` : ''}`
				);
			} else {
				const reason = item.message ? ` — ${item.message}` : '';
				lines.push(`✗ ${item.doi} — ${STATUS_LABELS[item.status] || item.status}${reason}`);
			}
		}
	}
	if (failed > 0) {
		lines.push('');
		lines.push('失败项的镜像尝试见 results 里的 attempts 字段。');
	}
	return lines.join('\n');
}

const STATUS_LABELS = {
	[STATUS_NOT_FOUND]: '镜像上没有这篇文章',
	[STATUS_CHALLENGE]: '镜像要求人机验证',
	[STATUS_ERROR]: '网络/HTTP/内容错误',
	[STATUS_NOT_CONFIGURED]: '尚未配置环境变量，请在启动 DSH 前设置 ZLIB_EMAIL/ZLIB_PASSWORD 或 ZLIB_COOKIE 与 ZLIB_DOMAIN',
	[STATUS_SESSION_EXPIRED]: '登录态已失效，请重新登录并更新 ZLIB_COOKIE 或账号环境变量后再试',
	[STATUS_DOMAIN_UNREACHABLE]: 'Z-Library 域名不可达，请检查 ZLIB_DOMAIN 或更换可用域名后重试',
	[STATUS_QUOTA_EXHAUSTED]: '今日下载配额已用尽，请等待配额重置或升级账户后再试',
	[STATUS_UNSUPPORTED_FORMAT]: '不支持的文件格式（仅支持 EPUB/PDF）',
	[STATUS_BAD_META]: '文件元数据损坏或无法解析',
	[STATUS_TOKEN_EXPIRED]: '预览令牌无效、已使用或已过期，请重新预览后再提交',
	[STATUS_WRITE_FAILED]: '写入元数据失败',
};

function formatBytes(n) {
	if (typeof n !== 'number') return '?';
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ── failure classification ──────────────────────────────────────────────────

/**
 * Nothing was downloaded. `challenge` outranks `not_found`: a captcha means we
 * never learned whether the article exists, and reporting "not found" would be
 * a false claim about the paper.
 */
function failedResult(doi, attempts) {
	const reasons = attempts.map((a) => a.reason);
	let status = STATUS_ERROR;
	if (reasons.some((r) => r.startsWith('captcha'))) status = STATUS_CHALLENGE;
	else if (reasons.length > 0 && reasons.every((r) => r.startsWith('no PDF link') || r.startsWith('HTTP 404')))
		status = STATUS_NOT_FOUND;
	const message =
		status === STATUS_NOT_FOUND
			? '所有镜像都返回"没有这篇文章"(或空页面)。'
			: status === STATUS_CHALLENGE
				? '至少一个镜像返回人机验证页面,无法确认文章是否存在。'
				: '所有镜像都失败了,原因见下。';
	return { ok: false, status, doi, message, attempts };
}

function notPdfReason(response) {
	return `not a PDF (HTTP ${response.status}, ${contentType(response)}), ${response.body.length} bytes`;
}

// ── input: DOI, URLs, paths ─────────────────────────────────────────────────

const DOI_RE = /^10\.\d{4,9}\/\S+$/;
/** A DOI inside free text or a URL. Stops at URL/query delimiters. */
const DOI_IN_TEXT_RE = /10\.\d{4,9}\/[^\s"'<>#?&]+/;

function firstString(args, key) {
	const value = args && typeof args[key] === 'string' ? args[key].trim() : '';
	return value || '';
}

/** Accept a bare DOI or a doi.org URL; reject anything that is not a DOI. */
function normalizeDoi(input) {
	const raw = typeof input === 'string' ? input.trim() : '';
	if (!raw) throw new Error('Missing `doi`. Pass a DOI such as 10.1038/nature12373.');
	const doi = raw
		.replace(/^doi:\s*/i, '')
		.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
		.replace(/\.pdf$/i, '')
		.trim();
	if (!DOI_RE.test(doi)) {
		throw new Error(`Not a DOI: ${raw}. Expected the form 10.<registrant>/<suffix>, e.g. 10.1038/nature12373.`);
	}
	return doi;
}

function parseHttpUrl(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Not a URL: ${raw}. Pass an http(s) link or use \`doi\` for a bare DOI.`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`Only http(s) URLs are supported, got ${url.protocol}`);
	}
	return url;
}

/** First DOI in a string, without a trailing sentence/URL punctuation. */
function extractDoi(text) {
	const match = DOI_IN_TEXT_RE.exec(String(text || ''));
	if (!match) return undefined;
	try {
		// Speculative: a DOI-shaped fragment that fails validation is not a DOI.
		return normalizeDoi(match[0].replace(/[.,;:)\]]+$/, ''));
	} catch {
		return undefined;
	}
}

/** No DOI in the URL: read the article page's citation metadata instead. */
async function doiFromPage(url, signal) {
	let page;
	try {
		page = await httpGet(url, { accept: 'text/html,*/*', timeoutMs: PAGE_TIMEOUT_MS, signal });
	} catch (error) {
		throw new Error(`URL 里没有 DOI,抓取页面也失败(${errorMessage(error)})。请直接传 DOI。`);
	}
	if (page.status >= 400) {
		throw new Error(`URL 里没有 DOI,页面又返回 HTTP ${page.status}。请直接传 DOI。`);
	}
	const html = page.body.toString('utf8');
	for (const pattern of CITATION_DOI_PATTERNS) {
		const match = pattern.exec(html);
		if (match) return normalizeDoi(match[1]);
	}
	const fallback = extractDoi(html);
	if (fallback) return fallback;
	throw new Error('URL 和页面里都没找到 DOI。请直接传 DOI(`doi` 参数)。');
}

const CITATION_DOI_PATTERNS = [
	/<meta[^>]+name=["']citation_doi["'][^>]*content=["']([^"']+)["']/i,
	/<meta[^>]+content=["']([^"']+)["'][^>]*name=["']citation_doi["']/i,
	/<meta[^>]+name=["'](?:dc\.identifier|DC\.Identifier|DOI)["'][^>]*content=["']([^"']+)["']/i,
	/doi\.org\/(10\.\d{4,9}\/[^\s"'<>]+)/i,
];

function decodeSafe(text) {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

async function resolveOutDir(ctx, exec) {
	const service = ctx.get('workingDirectory');
	if (service) {
		try {
			if (exec && exec.agent) return await service.ensure(exec.agent, exec.signal);
		} catch {
			// fall through to the default directory
		}
		if (service.defaultDirectory) return service.defaultDirectory;
	}
	return process.cwd();
}
