/* eslint-disable no-await-in-loop */
/* eslint-disable no-continue */
/* eslint-disable no-restricted-syntax */
import { execFileSync } from 'node:child_process';
import * as core from '@actions/core';
import * as github from '@actions/github';

type ReleaseKind = 'prerelease' | 'stable';

interface EnvironmentConfig {
	name: string;
	workflow: string;
	deployJob: string;
	release: ReleaseKind;
	promotionRequires?: string[];
}

interface DispatchRun {
	workflow_run_id: number;
	run_url: string;
	html_url: string;
}

interface WorkflowRun {
	id: number;
	workflow_id: number;
	event: string;
	head_branch: string;
	head_sha: string;
	status: string;
	conclusion: string | null;
	created_at: string;
	html_url: string;
}

type Octokit = ReturnType<typeof github.getOctokit>;

interface RunReleaseOptions {
	token: string;
	path: string;
	environment: string;
	environments: string;
	github: typeof github;
	output: (name: string, value: string) => void;
}

const waitTimeoutMs = 50 * 60 * 1000;
const pollIntervalMs = 15 * 1000;

const parseEnvironments = (input: string): EnvironmentConfig[] => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(input);
	} catch {
		throw new Error('The environments input must be a valid JSON array');
	}

	if (!Array.isArray(parsed) || parsed.length === 0) {
		throw new Error('The environments input must be a non-empty JSON array');
	}

	const configs = parsed.map((item: unknown, index: number): EnvironmentConfig => {
		if (!item || typeof item !== 'object' || Array.isArray(item)) {
			throw new Error(`Environment entry ${index + 1} must be an object`);
		}

		const value = item as Record<string, unknown>;
		if (
			typeof value.name !== 'string' || value.name.trim() === ''
			|| typeof value.workflow !== 'string' || !/^[^/\\]+\.ya?ml$/.test(value.workflow)
			|| typeof value.deployJob !== 'string' || value.deployJob.trim() === ''
			|| (value.release !== 'prerelease' && value.release !== 'stable')
			|| (
				value.promotionRequires !== undefined
				&& (!Array.isArray(value.promotionRequires)
					|| !value.promotionRequires.every((name) => typeof name === 'string'))
			)
		) {
			throw new Error(`Environment entry ${index + 1} has invalid configuration`);
		}

		return {
			name: value.name,
			workflow: value.workflow,
			deployJob: value.deployJob,
			release: value.release,
			...(value.promotionRequires === undefined
				? {}
				: { promotionRequires: value.promotionRequires as string[] }),
		};
	});

	const names = new Set<string>();
	const workflows = new Set<string>();
	for (const config of configs) {
		if (names.has(config.name)) {
			throw new Error(`Duplicate environment name: ${config.name}`);
		}
		if (workflows.has(config.workflow)) {
			throw new Error(`Each environment must use a distinct workflow; duplicate: ${config.workflow}`);
		}
		names.add(config.name);
		workflows.add(config.workflow);
	}

	for (const config of configs) {
		for (const requiredName of config.promotionRequires ?? []) {
			if (!names.has(requiredName) || requiredName === config.name) {
				throw new Error(`${config.name}: invalid promotion requirement: ${requiredName}`);
			}
		}
	}

	return configs;
};

const validateVersion = (value: unknown, repository: string): string => {
	const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
	const match = typeof value === 'string' && value.match(semver);
	if (
		!match
		|| (match[4] && match[4].split('.').some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0')))
	) {
		throw new Error(`${repository}: package.json must have a valid version without build metadata`);
	}
	return value;
};

const git = (args: string[]): string => execFileSync('git', args, { encoding: 'utf8' }).trim();

const githubRepoFromUrl = (value: string): { owner: string; repo: string } => {
	let normalized = value;
	const sshMatch = value.match(/^(?:git@|ssh:\/\/git@)github\.com[:/](.+)$/);
	if (sshMatch) {
		normalized = `https://github.com/${sshMatch[1]}`;
	}

	let url: URL;
	try {
		url = new URL(normalized);
	} catch {
		throw new Error('Unsupported GitHub repository URL in .gitmodules');
	}

	if (
		url.hostname.toLowerCase() !== 'github.com'
		|| !['https:', 'http:'].includes(url.protocol)
		|| url.username !== ''
		|| url.password !== ''
	) {
		throw new Error('Unsupported GitHub repository URL in .gitmodules');
	}

	const segments = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
	if (segments.length !== 2) {
		throw new Error('Expected a GitHub owner/repository URL in .gitmodules');
	}
	const repo = segments[1].replace(/\.git$/, '');
	if (!/^[\w.-]+$/.test(segments[0]) || !/^[\w.-]+$/.test(repo)) {
		throw new Error('Invalid GitHub owner/repository URL in .gitmodules');
	}
	return { owner: segments[0], repo };
};

const getComponentRepository = (path: string): {
	owner: string;
	repo: string;
	sha: string;
} => {
	if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) {
		throw new Error(`Invalid submodule path: ${path}`);
	}

	const configRecords = git(['config', '--null', '--list', '--file', '.gitmodules'])
		.split('\0')
		.filter(Boolean);
	const modules = new Map<string, { path?: string; url?: string }>();
	for (const record of configRecords) {
		const separator = record.indexOf('\n');
		if (separator < 0) continue;
		const key = record.slice(0, separator);
		const value = record.slice(separator + 1);
		const match = key.match(/^submodule\.(.+)\.(path|url)$/i);
		if (!match) continue;
		const entry = modules.get(match[1]) ?? {};
		entry[match[2].toLowerCase() as 'path' | 'url'] = value;
		modules.set(match[1], entry);
	}

	const matched = [...modules.values()].find((module) => module.path === path);
	if (!matched?.url) {
		throw new Error(`Submodule path ${path} was not found in .gitmodules or has no URL`);
	}

	let repoUrl = matched.url;
	if (repoUrl.startsWith('../') || repoUrl.startsWith('./')) {
		const origin = githubRepoFromUrl(git(['remote', 'get-url', 'origin']));
		const resolved = new URL(repoUrl, `https://github.com/${origin.owner}/${origin.repo}/`);
		repoUrl = resolved.toString();
	}
	const { owner, repo } = githubRepoFromUrl(repoUrl);

	const treeEntry = git(['-c', 'core.quotePath=false', 'ls-tree', '-z', 'HEAD', '--', path]);
	const entry = treeEntry.split('\0').filter(Boolean);
	if (entry.length !== 1) {
		throw new Error(`${path} is not a submodule recorded in the checked-out commit`);
	}
	const match = entry[0].match(/^160000 commit ([a-f0-9]{40}|[a-f0-9]{64})\t(.*)$/);
	if (!match || match[2] !== path) {
		throw new Error(`${path} is not a submodule recorded in the checked-out commit`);
	}

	return { owner, repo, sha: match[1] };
};

const isNotFound = (error: unknown): boolean => typeof error === 'object'
	&& error !== null
	&& 'status' in error
	&& error.status === 404;

const getLatestRun = async (
	client: Octokit,
	owner: string,
	repo: string,
	workflowId: number,
	sha: string,
	tag: string,
): Promise<WorkflowRun | undefined> => {
	const runs = await client.paginate(client.rest.actions.listWorkflowRuns, {
		owner,
		repo,
		workflow_id: workflowId,
		event: 'workflow_dispatch',
		head_sha: sha,
		per_page: 100,
	});
	const matches = (runs as WorkflowRun[])
		.filter((run) => run.head_branch === tag && run.head_sha === sha)
		.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at) || right.id - left.id);
	return matches[0];
};

const getWorkflow = async (
	client: Octokit,
	owner: string,
	repo: string,
	config: EnvironmentConfig,
): Promise<number> => {
	const { data } = await client.rest.actions.getWorkflow({
		owner,
		repo,
		workflow_id: config.workflow,
	});
	if (data.path !== `.github/workflows/${config.workflow}` || data.state !== 'active') {
		throw new Error(`${repo}: workflow ${config.workflow} is missing, inactive, or has an unexpected path`);
	}
	return data.id;
};

const assertDeploymentSuccess = async (
	client: Octokit,
	owner: string,
	repo: string,
	run: WorkflowRun,
	deployJob: string,
): Promise<void> => {
	if (run.status !== 'completed') {
		throw new Error(`${repo}: deployment ${run.html_url} is still ${run.status}`);
	}
	if (run.conclusion !== 'success') {
		throw new Error(`${repo}: deployment failed; rerun ${run.html_url} before retrying`);
	}

	const jobs = await client.paginate(client.rest.actions.listJobsForWorkflowRun, {
		owner,
		repo,
		run_id: run.id,
		filter: 'latest',
		per_page: 100,
	});
	const deployments = jobs.filter((job) => job.name === deployJob);
	if (deployments.length !== 1 || deployments[0].conclusion !== 'success') {
		throw new Error(`${repo}: ${deployJob} did not succeed in ${run.html_url}; investigate before retrying`);
	}
};

const waitForRun = async (
	client: Octokit,
	owner: string,
	repo: string,
	runId: number,
	workflowId: number,
	sha: string,
	tag: string,
	deployJob: string,
): Promise<WorkflowRun> => {
	const deadline = Date.now() + waitTimeoutMs;
	while (Date.now() < deadline) {
		const { data } = await client.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
		const run = data as WorkflowRun;
		if (
			run.workflow_id !== workflowId
			|| run.event !== 'workflow_dispatch'
			|| run.head_branch !== tag
			|| run.head_sha !== sha
		) {
			throw new Error(`${repo}: dispatched run ${runId} does not match ${tag} at ${sha}`);
		}
		if (run.status === 'completed') {
			await assertDeploymentSuccess(client, owner, repo, run, deployJob);
			return run;
		}
		await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
	}
	throw new Error(`${repo}: timed out waiting for workflow run ${runId}`);
};

const waitForExistingRun = async (
	client: Octokit,
	owner: string,
	repo: string,
	run: WorkflowRun,
	deployJob: string,
): Promise<WorkflowRun> => {
	const deadline = Date.now() + waitTimeoutMs;
	let current = run;
	while (current.status !== 'completed' && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
		const { data } = await client.rest.actions.getWorkflowRun({
			owner,
			repo,
			run_id: current.id,
		});
		current = data as WorkflowRun;
	}
	if (current.status !== 'completed') {
		throw new Error(`${repo}: timed out waiting for existing deployment ${current.html_url}`);
	}
	await assertDeploymentSuccess(client, owner, repo, current, deployJob);
	return current;
};

const verifyPromotionRequirements = async (
	client: Octokit,
	owner: string,
	repo: string,
	config: EnvironmentConfig,
	configs: EnvironmentConfig[],
	workflowIds: Map<string, number>,
	sha: string,
	tag: string,
): Promise<void> => {
	for (const requiredName of config.promotionRequires ?? []) {
		const required = configs.find((candidate) => candidate.name === requiredName)!;
		const workflowId = workflowIds.get(requiredName)!;
		const previousRun = await getLatestRun(client, owner, repo, workflowId, sha, tag);
		if (!previousRun) {
			throw new Error(`${repo}: cannot promote ${tag}; no successful ${requiredName} deployment exists`);
		}
		try {
			await waitForExistingRun(client, owner, repo, previousRun, required.deployJob);
		} catch (error) {
			const detail = error instanceof Error ? `: ${error.message}` : '';
			throw new Error(`${repo}: cannot promote ${tag}; ${requiredName} deployment has not succeeded${detail}`);
		}
	}
};

const runRelease = async (options: RunReleaseOptions): Promise<void> => {
	const { token, path, environment, output } = options;
	const configs = parseEnvironments(options.environments);
	const selected = configs.find((config) => config.name === environment);
	if (!selected) {
		throw new Error(`Unknown deployment environment: ${environment}`);
	}

	const { owner, repo, sha } = getComponentRepository(path);
	const client = options.github.getOctokit(token);
	let file;
	try {
		file = (await client.rest.repos.getContent({ owner, repo, path: 'package.json', ref: sha })).data;
	} catch (error) {
		const detail = error instanceof Error ? `: ${error.message}` : '';
		throw new Error(`${owner}/${repo}: cannot read package.json at ${sha}${detail}`);
	}
	if (Array.isArray(file) || file.type !== 'file' || file.encoding !== 'base64') {
		throw new Error(`${owner}/${repo}: unable to read package.json at ${sha}`);
	}

	let packageJson: unknown;
	try {
		packageJson = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
	} catch {
		throw new Error(`${owner}/${repo}: package.json at ${sha} is not valid JSON`);
	}
	const version = validateVersion(
		typeof packageJson === 'object' && packageJson !== null && 'version' in packageJson
			? packageJson.version
			: undefined,
		`${owner}/${repo}`,
	);
	output('version', version);

	let release;
	try {
		release = (await client.rest.repos.getReleaseByTag({ owner, repo, tag: version })).data;
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}

	let ref;
	try {
		ref = (await client.rest.git.getRef({ owner, repo, ref: `tags/${version}` })).data;
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}

	if (!ref) {
		if (release) throw new Error(`${owner}/${repo}: release ${version} has no tag`);
		ref = (await client.rest.git.createRef({
			owner,
			repo,
			ref: `refs/tags/${version}`,
			sha,
		})).data;
	}

	let tagObject = ref.object;
	for (let depth = 0; tagObject.type === 'tag' && depth < 10; depth += 1) {
		tagObject = (await client.rest.git.getTag({
			owner,
			repo,
			tag_sha: tagObject.sha,
		})).data.object;
	}
	if (tagObject.type !== 'commit' || tagObject.sha !== sha) {
		throw new Error(`${owner}/${repo}: tag ${version} does not point to the recorded submodule commit ${sha}`);
	}

	if (release?.draft) {
		throw new Error(`${owner}/${repo}: release ${version} is a draft`);
	}

	const workflowIds = new Map<string, number>();
	for (const config of configs) {
		workflowIds.set(config.name, await getWorkflow(client, owner, repo, config));
	}
	const workflowId = workflowIds.get(selected.name)!;
	let previousRun = await getLatestRun(client, owner, repo, workflowId, sha, version);
	if (previousRun?.status !== 'completed' && previousRun) {
		previousRun = await waitForExistingRun(client, owner, repo, previousRun, selected.deployJob);
	}
	if (previousRun?.status === 'completed') {
		await assertDeploymentSuccess(client, owner, repo, previousRun, selected.deployJob);
	}

	let releaseOutcome: string;
	if (!release) {
		release = (await client.rest.repos.createRelease({
			owner,
			repo,
			tag_name: version,
			name: version,
			prerelease: selected.release === 'prerelease',
		})).data;
		releaseOutcome = 'created';
	} else if (release.prerelease && selected.release === 'stable') {
		await verifyPromotionRequirements(
			client,
			owner,
			repo,
			selected,
			configs,
			workflowIds,
			sha,
			version,
		);
		release = (await client.rest.repos.updateRelease({
			owner,
			repo,
			release_id: release.id,
			prerelease: false,
		})).data;
		releaseOutcome = 'promoted';
	} else {
		releaseOutcome = 'reused';
	}
	output('release-url', release.html_url);
	output('release-outcome', releaseOutcome);

	if (previousRun?.conclusion === 'success') {
		output('deployment-outcome', 'skipped');
		output('deployment-run-url', previousRun.html_url);
		return;
	}

	let runId: number | undefined;
	let runUrl: string | undefined;
	try {
		const response = await client.request(
			'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
			{
				owner,
				repo,
				workflow_id: selected.workflow,
				ref: version,
				return_run_details: true,
			},
		);
		const dispatch: unknown = response.data;
		if (!dispatch || typeof dispatch !== 'object') {
			throw new Error(`${owner}/${repo}: workflow dispatch did not return a run ID and URL`);
		}
		const { workflow_run_id: dispatchedRunId, html_url: dispatchedRunUrl } = dispatch as Partial<DispatchRun>;
		runId = dispatchedRunId;
		runUrl = dispatchedRunUrl;
		if (typeof runId !== 'number' || !Number.isSafeInteger(runId) || !runUrl) {
			throw new Error(`${owner}/${repo}: workflow dispatch did not return a run ID and URL`);
		}
		output('deployment-run-url', runUrl);
		const completed = await waitForRun(
			client,
			owner,
			repo,
			runId,
			workflowId,
			sha,
			version,
			selected.deployJob,
		);
		output('deployment-outcome', 'success');
		output('deployment-run-url', completed.html_url);
	} catch (error) {
		if (runUrl) output('deployment-run-url', runUrl);
		output('deployment-outcome', 'failure');
		throw error;
	}
};

const main = async (): Promise<void> => {
	await runRelease({
		token: core.getInput('token', { required: true }),
		path: core.getInput('path', { required: true }),
		environment: core.getInput('environment', { required: true }),
		environments: core.getInput('environments', { required: true }),
		github,
		output: core.setOutput,
	});
};

main().catch((error: unknown) => {
	core.setFailed(error instanceof Error ? error.message : String(error));
});
