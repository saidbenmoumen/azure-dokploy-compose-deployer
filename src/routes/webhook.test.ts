import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { createHmac } from "crypto";
import type { RouterInputs } from "../lib/types/inputs";
import type { RouterOutputs } from "../lib/types/outputs";
import { DatabaseManager } from "../lib/database";
import { generateDbName, generatePreviewUrl } from "../lib/utils";

type ApplicationFixture = Pick<
	RouterOutputs["application"]["one"],
	| "applicationId"
	| "name"
	| "sourceType"
	| "customGitUrl"
	| "customGitBranch"
	| "owner"
	| "repository"
	| "branch"
	| "autoDeploy"
	| "env"
	| "serverId"
	| "environmentId"
>;

const repositoryUrl = "https://dev.azure.com/example/project/_git/website";
const githubSecret = "test-webhook-secret";
const envKeys = [
	"DATABASE_HOST",
	"DATABASE_USER",
	"DATABASE_PASSWORD",
	"DOKPLOY_URL",
	"DOKPLOY_API_TOKEN",
	"DOKPLOY_DEV_URL",
	"GITHUB_WEBHOOK_SECRET",
] as const;
const originalEnv = Object.fromEntries(
	envKeys.map((key) => [key, process.env[key]]),
);
let server: ReturnType<typeof Bun.serve>;
let webhookRouter: typeof import("./webhook")["webhookRouter"];
let applications: ApplicationFixture[];
let deployedIds: string[];
let readIds: string[];
let removedIds: string[];
let domains: Array<
	{ domainId: string; host: string; applicationId: string } &
	Partial<RouterInputs["domain"]["create"]>
>;
let duplicateCount: number;
let failDuplicate: boolean;
let failDomain: boolean;
let failReadId: string | null;
let returnIncompleteApplicationDetails: boolean;
const lock = spyOn(DatabaseManager.prototype, "withLock");
const createDatabase = spyOn(DatabaseManager.prototype, "createDatabase");
const dropDatabase = spyOn(DatabaseManager.prototype, "dropDatabase");

function application(
	applicationId: string,
	branch: string,
	overrides: Partial<ApplicationFixture> = {},
): ApplicationFixture {
	return {
		applicationId,
		name: applicationId,
		sourceType: "git",
		customGitUrl: repositoryUrl,
		customGitBranch: branch,
		owner: null,
		repository: null,
		branch: null,
		autoDeploy: true,
		env: "APP_ENV=production",
		serverId: null,
		environmentId: "environment-1",
		...overrides,
	};
}

function linkedApplication(
	applicationId: string,
	branch: string,
	overrides: Partial<ApplicationFixture> = {},
): ApplicationFixture {
	return application(applicationId, branch, {
		sourceType: "github",
		customGitUrl: null,
		customGitBranch: null,
		owner: "Example",
		repository: "website",
		branch,
		...overrides,
	});
}

function project() {
	return {
		projectId: "project-1",
		environments: [
			{
				environmentId: "environment-1",
				applications: applications.map((app) => ({
					applicationId: app.applicationId,
					name: app.name,
					applicationStatus: "done",
					serverId: app.serverId,
				})),
			},
		],
	};
}

async function push(branch: string, deleted = false) {
	return webhookRouter.request("/azure", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			eventType: "git.push",
			resource: {
				refUpdates: [
					{
						name: `refs/heads/${branch}`,
						newObjectId: (deleted ? "0" : "1").repeat(40),
					},
				],
				repository: {
					id: "repository-1",
					name: "website",
					remoteUrl: repositoryUrl,
					defaultBranch: "refs/heads/main",
				},
				pushedBy: { displayName: "Test user" },
			},
		}),
	});
}

async function githubPush(
	branch: string,
	options: { deleted?: boolean; signature?: string; event?: string } = {},
) {
	const body = JSON.stringify({
		ref: `refs/heads/${branch}`,
		deleted: options.deleted ?? false,
		repository: {
			id: 4242,
			name: "website",
			full_name: "example/website",
			default_branch: "staging",
			clone_url: "https://github.com/example/website.git",
			ssh_url: "git@github.com:example/website.git",
			owner: { login: "example" },
		},
		pusher: { name: "Test user" },
	});
	const signature =
		options.signature ??
		`sha256=${createHmac("sha256", githubSecret).update(body).digest("hex")}`;
	return webhookRouter.request("/github", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": options.event ?? "push",
			"X-Hub-Signature-256": signature,
		},
		body,
	});
}

beforeAll(async () => {
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request) => {
			const url = new URL(request.url);
			switch (url.pathname) {
				case "/project.all":
					return Response.json([project()]);
				case "/project.one":
					return Response.json(project());
				case "/application.one": {
					const id = url.searchParams.get("applicationId")!;
					readIds.push(id);
					if (id === failReadId) {
						return Response.json(
							{ message: "Application read failed" },
							{ status: 503 },
						);
					}
					if (returnIncompleteApplicationDetails) {
						return Response.json({ applicationId: id, name: id });
					}
					return Response.json(
						applications.find((app) => app.applicationId === id),
					);
				}
				case "/application.deploy": {
					const body = (await request.json()) as { applicationId: string };
					deployedIds.push(body.applicationId);
					return Response.json(true);
				}
				case "/project.duplicate": {
					const body = (await request.json()) as {
						selectedServices: Array<{ id: string }>;
					};
					const source = applications.find(
						(app) => app.applicationId === body.selectedServices[0]!.id,
					)!;
					duplicateCount++;
					applications.push({
						...source,
						applicationId: "preview",
						name: `${source.name} (copy)`,
					});
					domains.push({
						domainId: "copied-domain",
						host: "staging.example.com",
						applicationId: "preview",
					});
					if (failDuplicate) {
						applications.push(application("unrelated-new-app", "main"));
						return Response.json(
							{ message: "Duplication partially failed" },
							{ status: 500 },
						);
					}
					return Response.json({ environmentId: "environment-1" });
				}
				case "/application.update": {
					const body = (await request.json()) as Partial<ApplicationFixture>;
					Object.assign(
						applications.find((app) => app.applicationId === body.applicationId)!,
						body,
					);
					return Response.json(true);
				}
				case "/application.delete": {
					const body = (await request.json()) as { applicationId: string };
					removedIds.push(body.applicationId);
					applications = applications.filter(
						(app) => app.applicationId !== body.applicationId,
					);
					return Response.json(true);
				}
				case "/domain.byApplicationId":
					return Response.json(
						domains.filter((domain) =>
							domain.applicationId === url.searchParams.get("applicationId"),
						),
					);
				case "/domain.delete": {
					const body = (await request.json()) as { domainId: string };
					domains = domains.filter((domain) => domain.domainId !== body.domainId);
					return Response.json(true);
				}
				case "/domain.create": {
					if (failDomain) {
						return Response.json(
							{ message: "Domain creation failed" },
							{ status: 500 },
						);
					}
					const body = (await request.json()) as {
						applicationId: string;
						host: string;
					};
					domains.push({ ...body, domainId: "preview-domain" });
					return Response.json(true);
				}
				default:
					return Response.json(
						{ message: "Unexpected test API request" },
						{ status: 500 },
					);
			}
		},
	});
	process.env.DATABASE_HOST = "127.0.0.1";
	process.env.DATABASE_USER = "test";
	process.env.DATABASE_PASSWORD = "test";
	process.env.DOKPLOY_URL = server.url.toString().replace(/\/$/, "");
	process.env.DOKPLOY_API_TOKEN = "test-token";
	process.env.DOKPLOY_DEV_URL = "preview.example.com";
	process.env.GITHUB_WEBHOOK_SECRET = githubSecret;
	({ webhookRouter } = await import("./webhook"));
});

beforeEach(() => {
	applications = [];
	deployedIds = [];
	readIds = [];
	removedIds = [];
	domains = [];
	duplicateCount = 0;
	failDuplicate = false;
	failDomain = false;
	failReadId = null;
	returnIncompleteApplicationDetails = false;
	lock.mockClear();
	lock.mockImplementation(async (_name, operation) => operation());
	createDatabase.mockClear();
	createDatabase.mockImplementation(async (database) => ({
		database,
		username: "preview-user",
		password: "preview-password",
		connectionUrl: `mariadb://preview-user:preview-password@database:3306/${database}`,
	}));
	dropDatabase.mockClear();
	dropDatabase.mockResolvedValue(undefined);
});

afterAll(() => {
	server?.stop(true);
	lock.mockRestore();
	createDatabase.mockRestore();
	dropDatabase.mockRestore();
	for (const key of envKeys) {
		if (originalEnv[key] === undefined) delete process.env[key];
		else process.env[key] = originalEnv[key];
	}
});

describe("webhooks with summary-only Dokploy project responses", () => {
	test("deploys every enabled repository and branch match using application details", async () => {
		applications = [
			application("live", "main"),
			application("failover", "main", { serverId: "remote-server" }),
			application("disabled", "main", { autoDeploy: false }),
			application("staging", "staging"),
			application("other-repository", "main", {
				customGitUrl: "https://dev.azure.com/example/other/_git/website",
			}),
		];
		const response = await push("main");
		expect(response.status).toBe(200);
		expect(deployedIds.sort()).toEqual(["failover", "live"]);
		expect(await response.json()).toMatchObject({
			success: true,
			skippedApplicationIds: ["disabled"],
		});
		expect(readIds.sort()).toEqual([
			"disabled", "failover", "live", "other-repository", "staging",
		]);
	});

	test("creates a preview using the duplicated application's full configuration", async () => {
		applications = [
			application("staging", "staging", {
				env: "KEEP=value\nDATABASE_URL=\nWP_HOME=https://staging.example.com",
				serverId: "remote-server",
			}),
		];
		const response = await push("feature/login");
		expect(response.status).toBe(200);
		expect(duplicateCount).toBe(1);
		expect(deployedIds).toEqual(["preview"]);
		const preview = applications.find((app) => app.applicationId === "preview")!;
		const host = generatePreviewUrl(
			"website", "repository-1", "feature/login", "preview.example.com",
		);
		expect(preview).toMatchObject({
			name: "@feature/login",
			customGitBranch: "feature/login",
			serverId: "remote-server",
		});
		expect(preview.env).toContain("KEEP=value");
		expect(preview.env).toContain(`WP_HOME=https://${host}`);
		expect(preview.env).toContain("DATABASE_URL=mariadb://preview-user:");
		expect(createDatabase).toHaveBeenCalledTimes(1);
		expect(domains).toEqual([
			{
				applicationId: "preview",
				host,
				domainId: "preview-domain",
				domainType: "application",
				port: 80,
				https: true,
				certificateType: "letsencrypt",
			},
		]);
		expect(removedIds).toEqual([]);
	});

	test("rejects incomplete application details instead of reporting no matches", async () => {
		applications = [application("live", "main")];
		returnIncompleteApplicationDetails = true;
		const response = await push("main");
		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({
			success: false,
			message: "Incomplete Dokploy application.one response for application=live",
		});
		expect(deployedIds).toEqual([]);
	});

	test("cleans up a duplicate after a partially failed duplication response", async () => {
		applications = [application("staging", "staging")];
		failDuplicate = true;
		const response = await push("feature/login");
		expect(response.status).toBe(500);
		expect(removedIds).toEqual(["preview"]);
		expect(applications.map((app) => app.applicationId)).toEqual([
			"staging", "unrelated-new-app",
		]);
		expect(deployedIds).toEqual([]);
		expect(createDatabase).not.toHaveBeenCalled();
	});

	test("removes the database and app after preview domain creation fails", async () => {
		applications = [application("staging", "staging", { env: "DATABASE_URL=" })];
		failDomain = true;
		const response = await push("feature/login");
		expect(response.status).toBe(500);
		expect(removedIds).toEqual(["preview"]);
		expect(dropDatabase).toHaveBeenCalledWith(
			generateDbName("website", "repository-1", "feature/login"),
		);
		expect(deployedIds).toEqual([]);
	});

	test("fails the request when detail retrieval fails rather than creating a replacement preview", async () => {
		applications = [
			application("staging", "staging"),
			application("existing", "feature/login"),
		];
		failReadId = "existing";
		const response = await push("feature/login");
		expect(response.status).toBe(500);
		expect(duplicateCount).toBe(0);
		expect(deployedIds).toEqual([]);
	});

	test("deploys staging directly and uses fresh auto-deploy values on subsequent pushes", async () => {
		applications = [application("staging", "staging")];
		expect((await push("staging")).status).toBe(200);
		expect(deployedIds).toEqual(["staging"]);
		applications[0]!.autoDeploy = false;
		expect((await push("feature/login")).status).toBe(200);
		expect(duplicateCount).toBe(0);
		expect(lock).not.toHaveBeenCalled();
	});

	test("does not duplicate an existing preview with auto deploy disabled", async () => {
		applications = [
			application("staging", "staging"),
			application("existing", "feature/login", {
				name: "@feature/login",
				autoDeploy: null,
			}),
		];
		const response = await push("feature/login");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			skippedApplicationIds: ["existing"],
		});
		expect(duplicateCount).toBe(0);
		expect(deployedIds).toEqual([]);
	});

	test("finds an existing preview during the post-lock inventory refresh", async () => {
		applications = [application("staging", "staging")];
		lock.mockImplementation(async (_name, operation) => {
			applications.push(
				application("existing", "feature/login", { name: "@feature/login" }),
			);
			return operation();
		});
		expect((await push("feature/login")).status).toBe(200);
		expect(deployedIds).toEqual(["existing"]);
		expect(duplicateCount).toBe(0);
	});

	test("removes a disabled preview and its database using the full environment", async () => {
		const database = generateDbName("website", "repository-1", "feature/login");
		applications = [
			application("existing", "feature/login", {
				name: "@feature/login",
				autoDeploy: false,
				env: `DATABASE_URL=mariadb://user:password@database:3306/${database}`,
			}),
		];
		expect((await push("feature/login", true)).status).toBe(200);
		expect(removedIds).toEqual(["existing"]);
		expect(dropDatabase).toHaveBeenCalledWith(database);
	});

	test("creates previews without database or home URL overrides when staging has neither key", async () => {
		applications = [application("staging", "staging", { env: "KEEP=value" })];
		expect((await push("feature/login")).status).toBe(200);
		const preview = applications.find((app) => app.applicationId === "preview")!;
		expect(preview.env).toBe("KEEP=value");
		expect(createDatabase).not.toHaveBeenCalled();
		expect(deployedIds).toEqual(["preview"]);
	});
});

describe("GitHub webhooks", () => {
	test("rejects deliveries without a valid signature before reading Dokploy", async () => {
		applications = [application("live", "main", {
			customGitUrl: "https://github.com/example/website.git",
		})];
		const response = await githubPush("main", { signature: "sha256=invalid" });
		expect(response.status).toBe(401);
		expect(readIds).toEqual([]);
		expect(deployedIds).toEqual([]);
	});

	test("fails closed when the webhook secret is not configured", async () => {
		delete process.env.GITHUB_WEBHOOK_SECRET;
		try {
			expect((await githubPush("main")).status).toBe(500);
			expect(readIds).toEqual([]);
		} finally {
			process.env.GITHUB_WEBHOOK_SECRET = githubSecret;
		}
	});

	test("acknowledges ping events and ignores other event types", async () => {
		const ping = await githubPush("main", { event: "ping" });
		expect(ping.status).toBe(200);
		expect(await ping.json()).toMatchObject({ success: true });
		const pullRequest = await githubPush("main", { event: "pull_request" });
		expect(await pullRequest.json()).toMatchObject({ success: false });
		expect(readIds).toEqual([]);
	});

	test("deploys Git applications and leaves linked applications to Dokploy", async () => {
		applications = [
			application("git-https", "main", {
				customGitUrl: "https://github.com/Example/Website.git",
			}),
			application("git-ssh", "main", {
				customGitUrl: "git@github.com:example/website.git",
			}),
			application("git-disabled", "main", {
				customGitUrl: "https://github.com/example/website",
				autoDeploy: false,
			}),
			linkedApplication("linked", "main"),
			linkedApplication("linked-disabled", "main", { autoDeploy: false }),
			linkedApplication("linked-other-repository", "main", {
				repository: "other",
			}),
			application("azure", "main"),
		];
		const response = await githubPush("main");
		expect(response.status).toBe(200);
		expect(deployedIds.sort()).toEqual(["git-https", "git-ssh"]);
		const result = (await response.json()) as {
			skippedApplicationIds: string[];
			dokployManagedApplicationIds: string[];
		};
		expect(result.skippedApplicationIds.sort()).toEqual([
			"git-disabled", "linked-disabled",
		]);
		expect(result.dokployManagedApplicationIds).toEqual(["linked"]);
	});

	test("does not match GitHub applications on Azure pushes", async () => {
		applications = [
			application("azure", "main"),
			application("git-github", "main", {
				customGitUrl: "https://github.com/example/website.git",
			}),
			linkedApplication("linked", "main"),
		];
		expect((await push("main")).status).toBe(200);
		expect(deployedIds).toEqual(["azure"]);
	});

	test("creates a preview from a linked staging application and deploys it once", async () => {
		applications = [
			linkedApplication("staging", "staging", {
				env: "KEEP=value\nDATABASE_URL=\nWP_HOME=https://staging.example.com",
				serverId: "remote-server",
			}),
		];
		const response = await githubPush("feature/login");
		expect(response.status).toBe(200);
		expect(duplicateCount).toBe(1);
		expect(deployedIds).toEqual(["preview"]);
		const preview = applications.find((app) => app.applicationId === "preview")!;
		const host = generatePreviewUrl(
			"website", "4242", "feature/login", "preview.example.com",
		);
		expect(preview).toMatchObject({
			name: "@feature/login",
			sourceType: "github",
			owner: "Example",
			repository: "website",
			branch: "feature/login",
			customGitBranch: null,
			serverId: "remote-server",
		});
		expect(preview.env).toContain("KEEP=value");
		expect(preview.env).toContain(`WP_HOME=https://${host}`);
		expect(preview.env).toContain("DATABASE_URL=mariadb://preview-user:");
		expect(createDatabase).toHaveBeenCalledWith(
			generateDbName("website", "4242", "feature/login"),
		);
		expect(domains.map((domain) => domain.host)).toEqual([host]);
		expect(applications.find((app) => app.applicationId === "staging")).toMatchObject({
			branch: "staging",
		});
	});

	test("creates a preview from a Git staging application pointing at GitHub", async () => {
		applications = [
			application("staging", "staging", {
				customGitUrl: "git@github.com:example/website.git",
			}),
		];
		expect((await githubPush("feature/login")).status).toBe(200);
		expect(deployedIds).toEqual(["preview"]);
		expect(
			applications.find((app) => app.applicationId === "preview"),
		).toMatchObject({
			name: "@feature/login",
			customGitBranch: "feature/login",
			branch: null,
		});
	});

	test("leaves later pushes to a linked preview to Dokploy", async () => {
		applications = [
			linkedApplication("staging", "staging"),
			linkedApplication("existing", "feature/login", { name: "@feature/login" }),
		];
		const response = await githubPush("feature/login");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			applicationIds: [],
			dokployManagedApplicationIds: ["existing"],
		});
		expect(duplicateCount).toBe(0);
		expect(deployedIds).toEqual([]);
	});

	test("does not create previews for the default or protected branches", async () => {
		applications = [linkedApplication("live", "main")];
		expect((await githubPush("staging")).status).toBe(200);
		expect((await githubPush("production")).status).toBe(200);
		expect(duplicateCount).toBe(0);
		expect(deployedIds).toEqual([]);
	});

	test("removes a linked preview and its database when the branch is deleted", async () => {
		const database = generateDbName("website", "4242", "feature/login");
		applications = [
			linkedApplication("staging", "staging"),
			linkedApplication("existing", "feature/login", {
				name: "@feature/login",
				env: `DATABASE_URL=mariadb://user:password@database:3306/${database}`,
			}),
		];
		expect((await githubPush("feature/login", { deleted: true })).status).toBe(200);
		expect(removedIds).toEqual(["existing"]);
		expect(dropDatabase).toHaveBeenCalledWith(database);
	});

	test("never removes applications when a protected branch is deleted", async () => {
		applications = [linkedApplication("staging", "staging", { name: "@staging" })];
		expect((await githubPush("staging", { deleted: true })).status).toBe(200);
		expect(removedIds).toEqual([]);
	});

	test("removes a linked duplicate after preview domain creation fails", async () => {
		applications = [linkedApplication("staging", "staging", { env: "DATABASE_URL=" })];
		failDomain = true;
		const response = await githubPush("feature/login");
		expect(response.status).toBe(500);
		expect(removedIds).toEqual(["preview"]);
		expect(dropDatabase).toHaveBeenCalledWith(
			generateDbName("website", "4242", "feature/login"),
		);
		expect(deployedIds).toEqual([]);
	});
});
