// SPDX-License-Identifier: MIT
// Read-only GitHub access for the CI platform. Nothing here writes to a repo (no statuses, no webhooks).
//   heads:   git smart HTTP (`info/refs`), which is not metered by the REST API's rate limit;
//   files:   raw.githubusercontent.com at a sha (not metered either);
//   tree:    one REST call per sha (cached by the caller);
//   Actions: REST, `actions/runs?head_sha=` and the run's jobs, for the shadow comparison.
// Unauthenticated by default (60 REST calls an hour per IP); a GITHUB_TOKEN secret is used when one is set.

const UA = "unkernel-ci-platform";

export interface GitHubEnv { GITHUB_TOKEN?: string }
export interface RateInfo { limit: number | null; remaining: number | null; reset: number | null; at: number }

export class GitHub {
	rate: RateInfo = { limit: null, remaining: null, reset: null, at: 0 };
	env: GitHubEnv;
	constructor(env: GitHubEnv) { this.env = env; }

	#headers(extra: Record<string, string> = {}): Headers {
		const h = new Headers({ "user-agent": UA, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...extra });
		if (this.env.GITHUB_TOKEN) h.set("authorization", `Bearer ${this.env.GITHUB_TOKEN}`);
		return h;
	}

	/** The sha of refs/heads/<branch>, from the smart-HTTP ref advertisement. */
	async head(repo: string, branch: string): Promise<string> {
		const r = await fetch(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, { headers: { "user-agent": `git/2.47 ${UA}`, "git-protocol": "version=1" } });
		if (!r.ok) throw new Error(`info/refs ${r.status}`);
		const text = await r.text();
		const m = new RegExp(`([0-9a-f]{40}) refs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\n|\\0|$)`).exec(text);
		if (!m) throw new Error(`no refs/heads/${branch} in the advertisement`);
		return m[1]!;
	}

	/** A file at a sha, or null when it does not exist. */
	async raw(repo: string, sha: string, path: string): Promise<string | null> {
		const r = await fetch(`https://raw.githubusercontent.com/${repo}/${sha}/${path.split("/").map(encodeURIComponent).join("/")}`, { headers: { "user-agent": UA } });
		if (r.status === 404) return null;
		if (!r.ok) throw new Error(`raw ${path} ${r.status}`);
		return r.text();
	}

	async #api<T>(path: string, etag?: string | null): Promise<{ status: number; json?: T; etag: string | null }> {
		const r = await fetch(`https://api.github.com${path}`, { headers: this.#headers(etag ? { "if-none-match": etag } : {}) });
		const n = (k: string) => { const v = r.headers.get(k); return v === null ? null : Number(v); };
		this.rate = { limit: n("x-ratelimit-limit"), remaining: n("x-ratelimit-remaining"), reset: n("x-ratelimit-reset"), at: Date.now() };
		if (r.status === 304) return { status: 304, etag: etag ?? null };
		if (!r.ok) {
			const body = (await r.text()).slice(0, 200);
			throw new Error(`GitHub ${path.split("?")[0]} ${r.status}${this.rate.remaining === 0 ? " (rate limited until " + new Date((this.rate.reset ?? 0) * 1000).toISOString() + ")" : ""}: ${body}`);
		}
		return { status: r.status, json: (await r.json()) as T, etag: r.headers.get("etag") };
	}

	/** Every blob path of the tree at sha. */
	async files(repo: string, sha: string): Promise<string[]> {
		const r = await this.#api<{ tree: Array<{ path: string; type: string }>; truncated: boolean }>(`/repos/${repo}/git/trees/${sha}?recursive=1`);
		if (r.json!.truncated) throw new Error("tree listing truncated");
		return r.json!.tree.filter((t) => t.type === "blob").map((t) => t.path);
	}

	/** The commit's subject line and author time (one REST call). */
	async commit(repo: string, sha: string): Promise<{ message: string; at: string; author: string }> {
		const r = await this.#api<{ commit: { message: string; author: { date: string; name: string } } }>(`/repos/${repo}/commits/${sha}`);
		return { message: r.json!.commit.message.split("\n")[0]!.slice(0, 200), at: r.json!.commit.author.date, author: r.json!.commit.author.name };
	}

	/**
	 * The Actions run for this commit (push event) of `workflow` (file name; any workflow but dependabot's when
	 * unset), with the chosen job's timing when `job` is given. null when Actions has no such run (yet).
	 */
	async actions(repo: string, sha: string, workflow?: string, job?: string, etag?: string | null): Promise<{ notModified: true; etag: string | null } | { notModified: false; etag: string | null; run: ActionsRun | null }> {
		const r = await this.#api<{ workflow_runs: Array<Record<string, unknown>> }>(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`, etag);
		if (r.status === 304) return { notModified: true, etag: r.etag };
		const runs = (r.json!.workflow_runs ?? []).filter((w) => !String(w.path ?? "").startsWith("dynamic/") && (!workflow || String(w.path ?? "").endsWith(`/${workflow}`)));
		// The first attempt of the push (or schedule) run; a re-run attempt counts as the same run.
		runs.sort((a, b) => Date.parse(String(a.created_at)) - Date.parse(String(b.created_at)));
		const w = runs.find((x) => x.event === "push") ?? runs[0];
		if (!w) return { notModified: false, etag: r.etag, run: null };
		const started = Date.parse(String(w.run_started_at ?? w.created_at)), updated = Date.parse(String(w.updated_at));
		const run: ActionsRun = {
			id: Number(w.id), name: String(w.name), event: String(w.event), status: String(w.status), conclusion: (w.conclusion as string | null) ?? null,
			url: String(w.html_url), startedAt: new Date(started).toISOString(), updatedAt: new Date(updated).toISOString(),
			durationMs: w.status === "completed" ? updated - started : null, attempt: Number(w.run_attempt ?? 1), job: null,
		};
		if (job && w.status === "completed") {
			try {
				const jr = await this.#api<{ jobs: Array<Record<string, unknown>> }>(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
				const jj = jr.json!.jobs.find((x) => x.name === job || String(x.name).startsWith(`${job} `));
				if (jj) {
					const s = Date.parse(String(jj.started_at)), c = Date.parse(String(jj.completed_at));
					run.job = { name: String(jj.name), conclusion: (jj.conclusion as string | null) ?? null, durationMs: Number.isFinite(c - s) ? c - s : null };
				}
			} catch (e) { run.jobError = String((e as Error).message ?? e).slice(0, 200); }
		}
		return { notModified: false, etag: r.etag, run };
	}
}

export interface ActionsRun {
	id: number; name: string; event: string; status: string; conclusion: string | null; url: string;
	startedAt: string; updatedAt: string; durationMs: number | null; attempt: number;
	job: { name: string; conclusion: string | null; durationMs: number | null } | null; jobError?: string;
}
