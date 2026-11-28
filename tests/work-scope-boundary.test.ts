import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ConductorToolRuntime, createConductorHttpHandler, IdempotentMutationExecutor, InMemoryIdempotencyStore } from '../src/index.js';
import { WorkScopeAuthorizer, type WorkScopeGrant, type WorkScopeStore } from '../src/transport/work-scope.js';

process.env.CONDUCTOR_SESSION_SECRET = 'test-work-context-secret-long-enough-for-hmac';

test('read-only client can bootstrap without being granted a write context', async () => {
  const store: WorkScopeStore = {
    async get() { return null; }, async set() {}, async delete() {},
  };
  const runtime = new ConductorToolRuntime({
    workItemCandidateProvider: {
      id: 'github',
      async getCapabilities() { return []; },
      async getWorkItemStatus() { throw new Error('unused'); },
      async listWorkItems() { return { repository: 'pyralisxc/conductor', items: [], truncated: false }; },
      async listWorkItemPullRequests() { return []; },
    },
  });
  const server = createServer((req, res) => void createConductorHttpHandler({
    runtime, publicUrl: 'http://127.0.0.1', oauthIssuer: 'http://127.0.0.1',
    workScope: new WorkScopeAuthorizer(store),
    verifier: { async verifyAccessToken(token) { return { token, clientId: 'read-only-client', scopes: ['conductor.read'], resource: new URL('http://127.0.0.1/mcp') }; } },
  })(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new Client({ name: 'read-only-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + address.port + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer read-token' } },
    }));
    const snapshot = await client.callTool({ name: 'work.bootstrap', arguments: { project: { id: 'pyralisxc/conductor' } } });
    assert.notEqual(snapshot.isError, true);
    const receipt = (snapshot.structuredContent as { receipt: { status: string; result: { workScope: unknown } } }).receipt;
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.result.workScope, null);
    const writeScope = await client.callTool({ name: 'work-scope.begin', arguments: { repository: 'pyralisxc/conductor' } });
    assert.equal(writeScope.isError, true);
  } finally {
    await client.close();
    server.close();
    await once(server, 'close');
  }
});

for (const events of [undefined, 'discovery-only'] as const) test(`MCP allows provider-authorized branch writes without work context (${events ?? 'disabled'})`, async () => {
  let providerCalls = 0;
  let deploymentCalls = 0;
  let routedComments = 0;
  let routedStatuses = 0;
  let routedClassifications = 0;
  let routedTriage = 0;
  const grants = new Map<string, WorkScopeGrant>();
  const store: WorkScopeStore = {
    async get(id) { return grants.get(id) ?? null; },
    async set(id, grant) { grants.set(id, grant); },
    async delete(id) { grants.delete(id); },
  };
  const runtime = new ConductorToolRuntime({
    deploymentProvider: {
      id: 'vercel',
      async getCapabilities() { return []; },
      async redeploy(input: { project: { repository?: string }; deploymentId: string }) {
        deploymentCalls++;
        if (input.project.repository === 'pyralisxc/Denied') throw { code: 'PERMISSION_DENIED', message: 'project is not connected' };
        return { deploymentId: input.deploymentId };
      },
    } as any,
    workItemProvider: {
      id: 'github-issues',
      async getCapabilities() { return []; },
      async getWorkItemStatus() { throw new Error('unused'); },
      async listWorkItems() { throw new Error('unused'); },
      async createWorkItem() { throw new Error('unused'); },
      async commentWorkItem(input) {
        routedComments++;
        return { repository: input.project.repository!, issueNumber: input.issueNumber, commentId: '3', url: 'https://github.com/pyralisxc/Other/issues/7#issuecomment-3' };
      },
      async updateWorkItemStatus(input) {
        routedStatuses++;
        return { ...workItem(input.project.repository!), status: input.status, state: input.status === 'done' ? 'closed' as const : 'open' as const };
      },
      async updateWorkItemClassification(input) {
        routedClassifications++;
        return { ...workItem(input.project.repository!), kind: input.kind ?? 'unknown', origin: input.origin ?? 'unknown' };
      },
      async updateWorkItemTriage(input) {
        routedTriage++;
        return { ...workItem(input.project.repository!), severity: input.severity ?? 'unknown', priority: input.priority ?? 'unknown', productionBlocking: input.productionBlocking ?? false };
      },
    },
    sourceControlMutationProvider: {
      id: 'github',
      async getCapabilities() { return []; },
      async createBranch(input) {
        providerCalls++;
        if (input.project.repository === 'pyralisxc/Denied') throw { code: 'PERMISSION_DENIED', message: 'provider denied repository' };
        return { repository: input.project.repository!, branch: input.branch, commitSha: input.fromSha };
      },
      async bootstrapIntegrationBranch(input) {
        providerCalls++;
        return {
          repository: input.project.repository!,
          branch: input.branch,
          commitSha: input.fromSha,
          defaultBranch: 'main',
          created: true,
          approvalReference: input.approvalReference,
        };
      },
      async deleteBranch(input) { providerCalls++; return { repository: input.project.repository!, branch: input.branch, commitSha: input.expectedHeadSha, deleted: true as const, containedIn: 'preview' }; },
      async createCommit() { throw new Error('unused'); },
      async createPullRequest() { throw new Error('unused'); },
      async commentPullRequest() { throw new Error('unused'); },
      async updatePullRequestLabels() { throw new Error('unused'); },
      async mergeIntegrationPullRequest() { throw new Error('unused'); },
      async reconcilePreviewPullRequest() { throw new Error('unused'); },
      async promotePullRequest() { throw new Error('unused'); },
    },
    mutationExecutor: new IdempotentMutationExecutor({ store: new InMemoryIdempotencyStore() }),
  });
  const server = createServer((req, res) => void createConductorHttpHandler({
    runtime, events,
    publicUrl: 'http://127.0.0.1',
    oauthIssuer: 'http://127.0.0.1',
    workScope: new WorkScopeAuthorizer(store),
    verifier: { async verifyAccessToken(token) { return { token, clientId: 'test-client', scopes: token === 'read-token' ? ['conductor.read'] : ['conductor.read', 'conductor.write'], resource: new URL('http://127.0.0.1/mcp') }; } },
  })(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new Client({ name: 'scope-test', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer test-token' } },
    }));
    const listed = await client.listTools();
    const beginTool = listed.tools.find(tool => tool.name === 'work-scope.begin');
    assert.ok(beginTool?.outputSchema, 'work-scope.begin advertises typed output');
    assert.ok(beginTool.description?.includes('no longer require'), 'legacy status is discoverable');
    assert.equal(listed.tools.some(tool => tool.name === 'work-scope.request' || tool.name === 'work-scope.approve'), false);
    const input = { project: { id: 'Other', repository: 'pyralisxc/Other' }, branch: 'work/scope-test', fromSha: 'a'.repeat(40), idempotencyKey: 'scope-boundary-test' };
    const allowed = await client.callTool({ name: 'git.branch.create', arguments: input });
    assert.notEqual(allowed.isError, true);
    assert.equal(providerCalls, 1);
    const second = await client.callTool({ name: 'git.branch.create', arguments: {
      ...input, project: { id: 'Conductor', repository: 'pyralisxc/Conductor' }, idempotencyKey: 'scope-second-repository',
    } });
    assert.notEqual(second.isError, true);
    assert.equal(providerCalls, 2);

    for (const [repository, key] of [['pyralisxc/Other', 'deploy-other'], ['pyralisxc/Conductor', 'deploy-conductor']]) {
      const deployed = await client.callTool({ name: 'deployment.redeploy', arguments: {
        project: { id: repository, repository }, deploymentId: 'dpl_disposable', idempotencyKey: key,
      } });
      assert.equal((deployed.structuredContent as { receipt: { status: string } }).receipt.status, 'succeeded');
    }
    const unconnected = await client.callTool({ name: 'deployment.redeploy', arguments: {
      project: { id: 'pyralisxc/Denied', repository: 'pyralisxc/Denied' }, deploymentId: 'dpl_disposable', idempotencyKey: 'deploy-denied',
    } });
    assert.equal((unconnected.structuredContent as { receipt: { status: string } }).receipt.status, 'failed');
    assert.equal(deploymentCalls, 3);

    const context = await client.callTool({ name: 'work-scope.begin', arguments: { repository: 'pyralisxc/Conductor' } });
    assert.notEqual(context.isError, true);
    const structured = context.structuredContent as { workContext: string; repository: string; expiresAt: number };
    const text = JSON.parse(((context.content as Array<{ text: string }>)[0]).text) as typeof structured;
    assert.deepEqual(structured, text, 'structured and legacy text consumers receive identical client-bound context');
    assert.equal(structured.repository, 'pyralisxc/conductor', 'the work-scope authorizer normalizes repository identity');
    assert.ok(structured.expiresAt > Date.now());
    const denied = await client.callTool({ name: 'git.branch.create', arguments: {
      ...input, project: { id: 'Denied', repository: 'pyralisxc/Denied' }, idempotencyKey: 'provider-denial-test',
    } });
    const deniedReceipt = (denied.structuredContent as { receipt: { status: string; error?: { code: string } } }).receipt;
    assert.equal(deniedReceipt.status, 'failed');
    assert.equal(deniedReceipt.error?.code, 'PERMISSION_DENIED');

    const readClient = new Client({ name: 'read-scope-test', version: '1.0.0' });
    try {
      await readClient.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + address.port + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer read-token' } },
      }));
      const noWrite = await readClient.callTool({ name: 'git.branch.create', arguments: { ...input, idempotencyKey: 'read-only-denial' } });
      assert.equal(noWrite.isError, true);
      const noDeployment = await readClient.callTool({ name: 'deployment.redeploy', arguments: {
        project: { id: 'Other', repository: 'pyralisxc/Other' }, deploymentId: 'dpl_disposable', idempotencyKey: 'readonly-deploy',
      } });
      assert.equal(noDeployment.isError, true);
      assert.equal(deploymentCalls, 3, 'read-only client must not reach the deployment provider');
      assert.equal(providerCalls, 3, 'read-only client must not reach the provider');
    } finally {
      await readClient.close();
    }

    const destination = { id: 'Other', repository: 'pyralisxc/Other' };
    const commentInput = { project: destination, issueNumber: 7, body: 'Additional evidence for the existing issue.', idempotencyKey: 'route-existing-evidence' };
    assert.notEqual((await client.callTool({ name: 'work-item.comment.create', arguments: commentInput })).isError, true);
    assert.notEqual((await client.callTool({ name: 'work-item.comment.create', arguments: commentInput })).isError, true);
    assert.equal(routedComments, 1);
    assert.notEqual((await client.callTool({ name: 'work-item.classification.update', arguments: { project: destination, issueNumber: 7, kind: 'bug', idempotencyKey: 'route-classify-existing' } })).isError, true);
    assert.notEqual((await client.callTool({ name: 'work-item.triage.update', arguments: { project: destination, issueNumber: 7, severity: 'high', priority: 'p1', productionBlocking: true, idempotencyKey: 'route-triage-existing' } })).isError, true);
    assert.notEqual((await client.callTool({ name: 'work-item.update-status', arguments: { project: destination, issueNumber: 7, status: 'done', idempotencyKey: 'route-close-duplicate' } })).isError, true);
    assert.equal(routedClassifications, 1);
    assert.equal(routedTriage, 1);
    assert.equal(routedStatuses, 1);
    assert.equal(providerCalls, 3);

  } finally {
    await client.close();
    server.close();
    await once(server, 'close');
  }
});

function workItem(repository: string) {
  return {
    repository, issueNumber: 7, url: `https://github.com/${repository}/issues/7`,
    title: 'Existing issue', body: 'Original description', state: 'open' as const,
    status: 'ready' as const, statusSource: 'label' as const,
    kind: 'unknown' as const, kindSource: 'default' as const,
    origin: 'unknown' as const, originSource: 'default' as const,
    severity: 'unknown' as const, severitySource: 'default' as const,
    priority: 'unknown' as const, prioritySource: 'default' as const, productionBlocking: false,
    labels: [], createdAt: '2026-09-24T00:00:00Z', updatedAt: '2026-09-24T00:00:00Z',
  };
}
