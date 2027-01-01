import { assert, mockHost, mount, test } from 'orca/testing'
import { buildWorkflowSnapshot, normalizeWorkflowJobs } from './github'
import * as panel from './panel'

function createSampleSnapshot(options?: { includeActiveAndFailed?: boolean }) {
  const now = Date.now()
  const includeActiveAndFailed = options?.includeActiveAndFailed ?? true

  return buildWorkflowSnapshot({
    repoInputs: [
      {
        projectId: 'proj-1',
        projectName: 'widget',
        repoFullName: 'acme/widget',
        path: '/repos/widget',
        openBranches: ['main', 'feat/workflows'],
        isFocused: true,
        error: null,
        rawRuns: includeActiveAndFailed
          ? [
              {
                id: 1001,
                name: 'CI',
                display_title: 'feat: live workflow status',
                run_number: 660,
                status: 'in_progress',
                conclusion: null,
                head_branch: 'feat/workflows',
                event: 'push',
                html_url: 'https://github.com/acme/widget/actions/runs/1001',
                created_at: new Date(now - 30_000).toISOString(),
                updated_at: new Date(now - 5_000).toISOString()
              },
              {
                id: 1000,
                name: 'Deploy',
                display_title: 'release v1.2',
                run_number: 120,
                status: 'completed',
                conclusion: 'failure',
                head_branch: 'main',
                event: 'push',
                html_url: 'https://github.com/acme/widget/actions/runs/1000',
                created_at: new Date(now - 300_000).toISOString(),
                updated_at: new Date(now - 240_000).toISOString()
              }
            ]
          : [
              {
                id: 1002,
                name: 'CI',
                display_title: 'all good',
                run_number: 661,
                status: 'completed',
                conclusion: 'success',
                head_branch: 'main',
                event: 'push',
                html_url: 'https://github.com/acme/widget/actions/runs/1002',
                created_at: new Date(now - 300_000).toISOString(),
                updated_at: new Date(now - 240_000).toISOString()
              }
            ]
      }
    ],
    focusedProjectId: 'proj-1',
    focusedBranch: 'feat/workflows',
    authStatus: 'ok',
    authError: null,
    fetchedAt: now
  })
}

test('panel separates active and failed runs into separate tabs and expands jobs', async () => {
  const snapshot = createSampleSnapshot({ includeActiveAndFailed: true })

  const host = mockHost({
    requests: {
      'workflows.get': () => ({ snapshot, refreshing: false }),
      'workflows.jobs': () => ({
        jobs: [
          {
            id: 99,
            name: 'test-suite',
            status: 'in_progress',
            conclusion: null,
            category: 'running',
            startedAtMs: Date.now() - 20_000,
            completedAtMs: null,
            htmlUrl: null,
            runnerName: null,
            steps: [
              { number: 1, name: 'Install', status: 'completed', conclusion: 'success', category: 'success' },
              { number: 2, name: 'Vitest', status: 'in_progress', conclusion: null, category: 'running' }
            ]
          }
        ]
      })
    }
  })

  const view = await mount(panel, { host })

  // Default tab ("Active") shows only running/queued runs
  assert.ok(view.find({ text: 'GitHub Workflows' }))
  assert.ok(view.find({ text: 'Running' }))
  assert.ok(view.find({ text: 'CI #660' }))
  assert.equal(view.find({ text: 'Deploy #120' }), null)

  // Expand jobs for the running run
  const expandButton = view.find({ type: 'Button', text: 'Show jobs' })
  assert.ok(expandButton)
  await view.press(expandButton)

  assert.ok(view.find({ text: 'test-suite' }))
  assert.ok(view.find({ text: '• Step 2: Vitest' }))

  // Switch to "Failed" tab -> shows failed run with red dot
  await view.select({ type: 'Tabs' }, 'failed')
  assert.ok(view.find({ text: 'Deploy #120' }))
  assert.ok(view.find({ text: 'Failed' }))
  assert.ok(view.find({ text: '●' }))
  assert.equal(view.find({ text: 'CI #660' }), null)

  // Switch to "Repos" tab
  await view.select({ type: 'Tabs' }, 'repos')
  assert.ok(view.find({ text: 'Focused' }))
  assert.ok(view.find({ text: 'acme/widget · Open: main, feat/workflows' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel shows empty callouts on active and failed tabs when all workflows succeed', async () => {
  const snapshot = createSampleSnapshot({ includeActiveAndFailed: false })
  const host = mockHost({
    requests: {
      'workflows.get': () => ({ snapshot, refreshing: false })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'No active workflows' }))

  await view.select({ type: 'Tabs' }, 'failed')
  assert.ok(view.find({ label: 'No failed workflows' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel recovers cleanly when workflows.get fails instead of hanging', async () => {
  const host = mockHost({
    requests: {
      'workflows.get': () => {
        throw new Error('Temporary connection error')
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Could not fetch everything' }))
  assert.ok(view.find({ text: /Temporary connection error/ }))
  assert.ok(view.find({ type: 'Button', text: 'Try again' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel accepts lower sequence numbers after workerId changes (worker restart)', async () => {
  const snapshot = createSampleSnapshot({ includeActiveAndFailed: false })
  const host = mockHost({
    requests: {
      'workflows.get': () => ({ snapshot, refreshing: false, workerId: 'worker-1', sequence: 20 }),
      'workflows.refresh': () => ({ snapshot, refreshing: false, workerId: 'worker-2', sequence: 1 })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'No active workflows' }))

  // Refresh after worker restarted with sequence=1 (< 20): must not hang or stay refreshing
  const refreshBtn = view.find({ type: 'IconButton', label: 'Refresh' })
  assert.ok(refreshBtn)
  await view.press(refreshBtn)

  assert.equal(view.find({ type: 'Spinner' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel switches organization via workflows.selectOrg even with 0 open repos', async () => {
  const now = Date.now()
  const orgs = [
    { id: 'open', label: 'Open repositories in Orca', kind: 'open' as const },
    { id: 'octocat', label: 'octocat (Personal)', kind: 'personal' as const },
    { id: 'acme', label: 'Org: acme', kind: 'organization' as const }
  ]

  const emptyOpenSnapshot = buildWorkflowSnapshot({
    repoInputs: [],
    focusedProjectId: null,
    focusedBranch: null,
    selectedOrgId: 'open',
    availableOrgs: orgs,
    authStatus: 'ok',
    authError: null,
    fetchedAt: now
  })

  const orgSnapshot = buildWorkflowSnapshot({
    repoInputs: [
      {
        projectId: 'gh:acme/widget',
        projectName: 'widget',
        repoFullName: 'acme/widget',
        path: '',
        openBranches: [],
        isFocused: false,
        error: null,
        rawRuns: [
          {
            id: 201,
            name: 'CI',
            run_number: 10,
            status: 'in_progress',
            conclusion: null,
            head_branch: 'main',
            created_at: new Date(now - 20_000).toISOString(),
            updated_at: new Date(now - 10_000).toISOString()
          }
        ]
      }
    ],
    focusedProjectId: null,
    focusedBranch: null,
    selectedOrgId: 'acme',
    availableOrgs: orgs,
    authStatus: 'ok',
    authError: null,
    fetchedAt: now
  })

  const host = mockHost({
    requests: {
      'workflows.get': () => ({ snapshot: emptyOpenSnapshot, refreshing: false }),
      'workflows.selectOrg': (input: { orgId: string }) => ({
        snapshot: input.orgId === 'acme' ? orgSnapshot : emptyOpenSnapshot,
        refreshing: false
      })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '0 open repositories in Orca' }))

  const orgSelect = view.find({ type: 'Select', label: 'Organization' })
  assert.ok(orgSelect)
  await view.select(orgSelect, 'acme')

  assert.ok(view.find({ text: 'CI #10' }))
  assert.ok(view.find({ text: '1 repository in acme' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

function sampleJob(id: number, status: string, runnerName: string | null, conclusion: string | null = null) {
  const [job] = normalizeWorkflowJobs([{ id, name: `job-${id}`, status, conclusion, runner_name: runnerName }])
  return job
}

test('panel shows runner names and picks up a newly assigned runner on the next update', async () => {
  const snapshot = createSampleSnapshot({ includeActiveAndFailed: true })
  const longName = `<b>${'runner-'.repeat(30)}</b>`
  let assigned = false
  let lateRunner = ''
  let calls = 0
  let jobRequests = 0
  const host = mockHost({
    requests: {
      'workflows.get': () => ({ snapshot, refreshing: false }),
      'workflows.refresh': () => ({
        snapshot: { ...snapshot, fetchedAt: snapshot.fetchedAt + ++calls },
        refreshing: false
      }),
      'workflows.jobs': () => {
        jobRequests += 1
        return {
          jobs: [
            sampleJob(1, 'in_progress', longName),
            sampleJob(2, assigned ? 'in_progress' : 'queued', assigned ? 'build-runner-2' : ''),
            sampleJob(3, 'completed', '', 'skipped'),
            sampleJob(4, 'in_progress', lateRunner)
          ]
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Show jobs' })

  assert.ok(view.find({ text: `Runner: ${longName}` }))
  assert.ok(view.find({ text: 'Waiting for a runner' }))
  assert.ok(view.find({ text: 'No runner assigned' }))
  // A running job without a name says so instead of dropping the line.
  assert.ok(view.find({ text: 'No runner yet' }))

  assigned = true
  await view.press({ type: 'IconButton', label: 'Refresh' })

  assert.ok(view.find({ text: 'Runner: build-runner-2' }))
  assert.equal(view.find({ text: 'Waiting for a runner' }), null)
  assert.equal(jobRequests, 2)

  // Job 4 still lacks a name, so the next update asks again.
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.equal(jobRequests, 3)

  // Every job has a runner or is done: further updates cost no more job requests.
  lateRunner = 'build-runner-3'
  await view.press({ type: 'IconButton', label: 'Refresh' })
  await view.press({ type: 'IconButton', label: 'Refresh' })
  assert.equal(jobRequests, 4)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel shows only the reason when nothing could be read', async () => {
  const snapshot = buildWorkflowSnapshot({
    repoInputs: [],
    focusedProjectId: null,
    focusedBranch: null,
    authStatus: 'missing_gh',
    authError: 'GitHub CLI (gh) was not found.'
  })
  const host = mockHost({ requests: { 'workflows.get': () => ({ snapshot, refreshing: false }) } })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'GitHub CLI not found' }))
  assert.equal(view.find({ type: 'Tabs' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
