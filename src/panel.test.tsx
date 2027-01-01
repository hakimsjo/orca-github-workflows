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
        projectName: 'qvitta',
        repoFullName: 'systembydesign/qvitta',
        path: '/repos/qvitta',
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
                html_url: 'https://github.com/systembydesign/qvitta/actions/runs/1001',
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
                html_url: 'https://github.com/systembydesign/qvitta/actions/runs/1000',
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
                html_url: 'https://github.com/systembydesign/qvitta/actions/runs/1002',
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

  // Default tab ("Aktiva") shows only running/queued runs
  assert.ok(view.find({ text: 'GitHub Workflows' }))
  assert.ok(view.find({ text: 'Pågående' }))
  assert.ok(view.find({ text: 'CI #660' }))
  assert.equal(view.find({ text: 'Deploy #120' }), null)

  // Expand jobs for the running run
  const expandButton = view.find({ type: 'Button', text: 'Visa jobb' })
  assert.ok(expandButton)
  await view.press(expandButton)

  assert.ok(view.find({ text: 'test-suite' }))
  assert.ok(view.find({ text: '• Steg 2: Vitest' }))

  // Switch to "Fel" tab -> shows failed run with red dot + Misslyckad
  await view.select({ type: 'Tabs' }, 'failed')
  assert.ok(view.find({ text: 'Deploy #120' }))
  assert.ok(view.find({ text: 'Misslyckad' }))
  assert.ok(view.find({ text: '●' }))
  assert.equal(view.find({ text: 'CI #660' }), null)

  // Switch to "Repon" tab
  await view.select({ type: 'Tabs' }, 'repos')
  assert.ok(view.find({ text: 'Fokuserat' }))
  assert.ok(view.find({ text: 'systembydesign/qvitta · Öppna: main, feat/workflows' }))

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
  assert.ok(view.find({ label: 'Inga aktiva workflows' }))

  await view.select({ type: 'Tabs' }, 'failed')
  assert.ok(view.find({ label: 'Inga misslyckade workflows' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel recovers cleanly when workflows.get fails instead of hanging', async () => {
  const host = mockHost({
    requests: {
      'workflows.get': () => {
        throw new Error('Tillfälligt anslutningsfel')
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Kunde inte hämta alla uppgifter' }))
  assert.ok(view.find({ text: /Tillfälligt anslutningsfel/ }))
  assert.ok(view.find({ type: 'Button', text: 'Försök igen' }))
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
  assert.ok(view.find({ label: 'Inga aktiva workflows' }))

  // Refresh after worker restarted with sequence=1 (< 20): must not hang or stay refreshing
  const refreshBtn = view.find({ type: 'IconButton', label: 'Uppdatera' })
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
    { id: 'open', label: 'Öppna repon i Orca', kind: 'open' as const },
    { id: 'hakimsjo', label: 'hakimsjo (Personligt)', kind: 'personal' as const },
    { id: 'systembydesign', label: 'Org: systembydesign', kind: 'organization' as const }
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
        projectId: 'gh:systembydesign/qvitta',
        projectName: 'qvitta',
        repoFullName: 'systembydesign/qvitta',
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
    selectedOrgId: 'systembydesign',
    availableOrgs: orgs,
    authStatus: 'ok',
    authError: null,
    fetchedAt: now
  })

  const host = mockHost({
    requests: {
      'workflows.get': () => ({ snapshot: emptyOpenSnapshot, refreshing: false }),
      'workflows.selectOrg': (input: { orgId: string }) => ({
        snapshot: input.orgId === 'systembydesign' ? orgSnapshot : emptyOpenSnapshot,
        refreshing: false
      })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '0 öppna repon i Orca' }))

  const orgSelect = view.find({ type: 'Select', label: 'Organisation' })
  assert.ok(orgSelect)
  await view.select(orgSelect, 'systembydesign')

  assert.ok(view.find({ text: 'CI #10' }))
  assert.ok(view.find({ text: '1 repon i systembydesign' }))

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
            sampleJob(2, assigned ? 'in_progress' : 'queued', assigned ? 'mac-mini-2' : ''),
            sampleJob(3, 'completed', '', 'skipped'),
            sampleJob(4, 'in_progress', lateRunner)
          ]
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Visa jobb' })

  assert.ok(view.find({ text: `Runner: ${longName}` }))
  assert.ok(view.find({ text: 'Väntar på runner' }))
  assert.ok(view.find({ text: 'Ingen runner tilldelad' }))
  // A running job without a name says so instead of dropping the line.
  assert.ok(view.find({ text: 'Ingen runner ännu' }))

  assigned = true
  await view.press({ type: 'IconButton', label: 'Uppdatera' })

  assert.ok(view.find({ text: 'Runner: mac-mini-2' }))
  assert.equal(view.find({ text: 'Väntar på runner' }), null)
  assert.equal(jobRequests, 2)

  // Job 4 still lacks a name, so the next update asks again.
  await view.press({ type: 'IconButton', label: 'Uppdatera' })
  assert.equal(jobRequests, 3)

  // Every job has a runner or is done: further updates cost no more job requests.
  lateRunner = 'mac-mini-3'
  await view.press({ type: 'IconButton', label: 'Uppdatera' })
  await view.press({ type: 'IconButton', label: 'Uppdatera' })
  assert.equal(jobRequests, 4)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
