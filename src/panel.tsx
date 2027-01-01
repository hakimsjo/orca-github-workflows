import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type { RepoSummary, SnapshotResponse, WorkflowJob, WorkflowOrgOption, WorkflowRun, WorkflowSnapshot, WorkflowStatusCategory } from './protocol'

const snapshotAtom = atom<WorkflowSnapshot | null>(null)
const refreshingAtom = atom<boolean>(false)
const activeTabAtom = atom<'active' | 'failed' | 'all' | 'repos'>('active', 'active', { persist: 'plugin' })
const selectedOrgAtom = atom<string>('open')
const selectedRepoAtom = atom<string>('repoFilter', 'all', { persist: 'plugin' })
const statusFilterAtom = atom<string>('statusFilter', 'all', { persist: 'plugin' })
const onlyOpenBranchesAtom = atom<boolean>('onlyOpenBranches', false, { persist: 'plugin' })

const expandedRunIdAtom = atom<number | null>(null)
const jobsByRunAtom = atom<Record<number, WorkflowJob[]>>({})
const jobsLoadingRunIdAtom = atom<number | null>(null)
const jobsErrorByRunAtom = atom<Record<number, string>>({})
const actionBusyRunIdAtom = atom<number | null>(null)
const actionErrorAtom = atom<string | null>(null)

let lastWorkerId: string | null = null
let lastSequence = -1
let refreshSafetyTimer: ReturnType<typeof setTimeout> | null = null
let lastFetchedAt: number | null = null
let jobsRefetchInFlight = false

function clearRefreshSafetyTimer(): void {
  if (refreshSafetyTimer) {
    clearTimeout(refreshSafetyTimer)
    refreshSafetyTimer = null
  }
}

function setRefreshingSafe(next: boolean): void {
  clearRefreshSafetyTimer()
  set(refreshingAtom, next)
  if (next) {
    refreshSafetyTimer = setTimeout(() => {
      refreshSafetyTimer = null
      if (read(refreshingAtom)) {
        set(refreshingAtom, false)
        set(actionErrorAtom, 'The update took too long. Try again.')
      }
    }, 32_000)
    refreshSafetyTimer.unref?.()
  }
}

function applySnapshotResponse(res: SnapshotResponse): void {
  if (res.workerId && res.workerId !== lastWorkerId) {
    lastWorkerId = res.workerId
    lastSequence = -1
  }
  const seq = typeof res.sequence === 'number' ? res.sequence : -1
  if (seq >= 0 && seq < lastSequence) {
    return
  }
  if (seq >= 0) {
    lastSequence = seq
  }
  if (res.snapshot !== undefined) {
    const fetchedAt = res.snapshot?.fetchedAt ?? null
    const isNewData = lastFetchedAt !== null && fetchedAt !== null && fetchedAt !== lastFetchedAt
    lastFetchedAt = fetchedAt
    set(snapshotAtom, res.snapshot)
    if (isNewData) void refetchWaitingJobs()
    if (res.snapshot?.selectedOrgId) {
      set(selectedOrgAtom, res.snapshot.selectedOrgId)
    }
  }
  setRefreshingSafe(Boolean(res.refreshing))
  if (res.error) {
    set(actionErrorAtom, res.error)
  } else if (!res.refreshing) {
    set(actionErrorAtom, null)
  }
}

function countRepos(count: number, prefix = ''): string {
  return `${count} ${prefix}${count === 1 ? 'repository' : 'repositories'}`
}

function NoRepos({ snapshot }: { snapshot: WorkflowSnapshot }) {
  return snapshot.selectedOrgId === 'open' ? (
    <EmptyState
      icon="folder"
      title="No open GitHub repositories"
      description="Add or show a Git project with a GitHub remote in Orca to see its workflows here."
    />
  ) : (
    <EmptyState
      icon="folder"
      title="No repositories"
      description={`${snapshot.selectedOrgId} has no repositories that your gh account can see.`}
    />
  )
}

function statusTone(category: WorkflowStatusCategory): Tone {
  switch (category) {
    case 'running':
      return 'accent'
    case 'queued':
      return 'warning'
    case 'failed':
      return 'danger'
    case 'success':
      return 'success'
    case 'cancelled':
    case 'other':
      return 'neutral'
  }
}

function statusLabel(category: WorkflowStatusCategory, conclusion?: string | null): string {
  switch (category) {
    case 'running':
      return 'Running'
    case 'queued':
      return 'Queued'
    case 'failed':
      if (conclusion === 'timed_out') return 'Timed out'
      if (conclusion === 'startup_failure') return 'Startup failure'
      if (conclusion === 'action_required') return 'Action required'
      return 'Failed'
    case 'success':
      return 'Succeeded'
    case 'cancelled':
      if (conclusion === 'skipped') return 'Skipped'
      return 'Cancelled'
    case 'other':
      return 'Unknown'
  }
}

// Always returns a line, so a running job with no name is visibly different from a panel without this code.
function runnerLabel(job: WorkflowJob): string {
  if (job.runnerName) return `Runner: ${job.runnerName}`
  if (job.status === 'completed') return 'No runner assigned'
  if (job.status === 'queued') return 'Waiting for a runner'
  return 'No runner yet'
}

// Jobs are only fetched on expand, so refetch the open run on new data while a job still lacks a runner.
async function refetchWaitingJobs(): Promise<void> {
  const runId = read(expandedRunIdAtom)
  if (runId === null || jobsRefetchInFlight || read(jobsLoadingRunIdAtom) === runId) return
  const waiting = read(jobsByRunAtom)[runId]?.some((job) => !job.runnerName && job.status !== 'completed')
  const run = read(snapshotAtom)?.runs.find((r) => r.id === runId)
  if (!waiting || !run) return

  jobsRefetchInFlight = true
  try {
    const res = await plugin.request(
      'workflows.jobs',
      { repoFullName: run.repoFullName, runId },
      { timeoutMs: 20_000 }
    )
    // A failed background refetch keeps the jobs already on screen.
    if (!res.error) set(jobsByRunAtom, { ...read(jobsByRunAtom), [runId]: res.jobs })
  } catch {
    // Same: the next update tries again.
  } finally {
    jobsRefetchInFlight = false
  }
}

async function handleRefresh(): Promise<void> {
  if (read(refreshingAtom)) return
  setRefreshingSafe(true)
  set(actionErrorAtom, null)
  try {
    const orgId = read(snapshotAtom)?.selectedOrgId ?? read(selectedOrgAtom)
    const res = await plugin.request('workflows.refresh', { orgId }, { timeoutMs: 35_000 })
    applySnapshotResponse(res)
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : 'Could not update workflows.')
  } finally {
    if (read(refreshingAtom)) {
      setRefreshingSafe(false)
    }
  }
}

async function handleSelectOrg(orgId: string): Promise<void> {
  set(selectedOrgAtom, orgId)
  set(selectedRepoAtom, 'all')
  set(actionErrorAtom, null)
  setRefreshingSafe(true)
  try {
    const res = await plugin.request('workflows.selectOrg', { orgId }, { timeoutMs: 35_000 })
    applySnapshotResponse(res)
  } catch (err) {
    setRefreshingSafe(false)
    set(actionErrorAtom, err instanceof Error ? err.message : 'Could not switch organization.')
  }
}

async function handleToggleJobs(run: WorkflowRun): Promise<void> {
  const current = read(expandedRunIdAtom)
  if (current === run.id) {
    set(expandedRunIdAtom, null)
    return
  }

  set(expandedRunIdAtom, run.id)
  const nextErrors = { ...read(jobsErrorByRunAtom) }
  delete nextErrors[run.id]
  set(jobsErrorByRunAtom, nextErrors)

  const cachedJobs = read(jobsByRunAtom)[run.id]
  if (cachedJobs && run.category !== 'running' && run.category !== 'queued') {
    return
  }

  set(jobsLoadingRunIdAtom, run.id)
  try {
    const res = await plugin.request(
      'workflows.jobs',
      { repoFullName: run.repoFullName, runId: run.id },
      { timeoutMs: 20_000 }
    )
    if (res.error) {
      set(jobsErrorByRunAtom, { ...read(jobsErrorByRunAtom), [run.id]: res.error })
    } else {
      set(jobsByRunAtom, { ...read(jobsByRunAtom), [run.id]: res.jobs })
    }
  } catch (err) {
    set(jobsErrorByRunAtom, {
      ...read(jobsErrorByRunAtom),
      [run.id]: err instanceof Error ? err.message : 'Could not fetch jobs.'
    })
  } finally {
    if (read(jobsLoadingRunIdAtom) === run.id) {
      set(jobsLoadingRunIdAtom, null)
    }
  }
}

async function handleRerun(run: WorkflowRun, failedOnly: boolean): Promise<void> {
  set(actionBusyRunIdAtom, run.id)
  set(actionErrorAtom, null)
  try {
    const res = await plugin.request(
      'workflows.rerun',
      { repoFullName: run.repoFullName, runId: run.id, failedOnly },
      { timeoutMs: 20_000 }
    )
    if (!res.ok) {
      set(actionErrorAtom, res.error ?? 'Could not re-run the workflow.')
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : 'Could not re-run the workflow.')
  } finally {
    set(actionBusyRunIdAtom, null)
  }
}

async function handleCancel(run: WorkflowRun): Promise<void> {
  set(actionBusyRunIdAtom, run.id)
  set(actionErrorAtom, null)
  try {
    const res = await plugin.request(
      'workflows.cancel',
      { repoFullName: run.repoFullName, runId: run.id },
      { timeoutMs: 20_000 }
    )
    if (!res.ok) {
      set(actionErrorAtom, res.error ?? 'Could not cancel the workflow.')
    }
  } catch (err) {
    set(actionErrorAtom, err instanceof Error ? err.message : 'Could not cancel the workflow.')
  } finally {
    set(actionBusyRunIdAtom, null)
  }
}

function handleFilterByRepo(repoFullName: string): void {
  set(selectedRepoAtom, repoFullName)
  set(statusFilterAtom, 'all')
  set(activeTabAtom, 'all')
}

export function setup(ctx: PanelContext): () => void {
  lastWorkerId = null
  lastSequence = -1
  lastFetchedAt = null
  jobsRefetchInFlight = false
  let receivedUpdateEvent = false

  ctx.subscriptions.push(
    plugin.on('workflows.updated', (payload) => {
      receivedUpdateEvent = true
      applySnapshotResponse(payload)
    })
  )

  void plugin
    .request('workflows.get', undefined, { timeoutMs: 15_000 })
    .then((res) => {
      if (receivedUpdateEvent && res.sequence === undefined) {
        return
      }
      applySnapshotResponse(res)
    })
    .catch((err) => {
      setRefreshingSafe(false)
      set(actionErrorAtom, err instanceof Error ? err.message : 'Could not reach the background process.')
    })

  return () => {
    clearRefreshSafetyTimer()
  }
}

function StatusBadge({ category, conclusion }: { category: WorkflowStatusCategory; conclusion?: string | null }) {
  const label = statusLabel(category, conclusion)
  if (category === 'failed') {
    return (
      <Box direction="row" align="center" gap="xs" border paddingX="sm" height={20} radius="full" shrink={false}>
        <Text size="xs" tone="danger">
          ●
        </Text>
        <Text size="xs" weight="medium">
          {label}
        </Text>
      </Box>
    )
  }
  return <Badge tone={statusTone(category)}>{label}</Badge>
}

function HeaderBar({ snapshot, refreshing }: { snapshot: WorkflowSnapshot | null; refreshing: boolean }) {
  const runningTotal = snapshot ? snapshot.counts.running + snapshot.counts.queued : 0
  const failedTotal = snapshot ? snapshot.counts.currentFailing : 0

  return (
    <Row justify="between" align="center" gap="sm">
      <Stack gap="none">
        <Row gap="xs" align="center" wrap>
          <Heading level={2}>GitHub Workflows</Heading>
          {runningTotal > 0 ? <Badge tone="accent">{`${runningTotal} active`}</Badge> : null}
          {failedTotal > 0 ? (
            <Box direction="row" align="center" gap="xs" border paddingX="sm" height={20} radius="full" shrink={false}>
              <Text size="xs" tone="danger">
                ●
              </Text>
              <Text size="xs" weight="medium">
                {`${failedTotal} failed`}
              </Text>
            </Box>
          ) : null}
        </Row>
        <Text muted size="xs">
          {snapshot
            ? snapshot.selectedOrgId === 'open'
              ? `${countRepos(snapshot.counts.repos, 'open ')} in Orca`
              : `${countRepos(snapshot.counts.repos)} in ${snapshot.selectedOrgId}`
            : 'Reading repositories...'}
        </Text>
      </Stack>
      <Row gap="xs" align="center">
        {refreshing ? <Spinner label="Updating workflows..." labelHidden /> : null}
        <IconButton
          icon="refresh"
          label="Refresh"
          tooltip="Fetch the latest workflow runs"
          variant="ghost"
          size="sm"
          disabled={refreshing}
          onPress={handleRefresh}
        />
      </Row>
    </Row>
  )
}

function OrgSelector({
  orgs,
  selectedOrgId
}: {
  orgs: WorkflowOrgOption[]
  selectedOrgId: string
}) {
  if (orgs.length <= 1 && selectedOrgId === 'open') return null

  return (
    <Select
      label="Organization"
      labelHidden
      value={selectedOrgId}
      options={[
        ...orgs.map((org) => ({ value: org.id, label: org.label })),
        // A stored choice that is no longer listed still needs a label.
        ...(orgs.some((org) => org.id === selectedOrgId) ? [] : [{ value: selectedOrgId, label: selectedOrgId }])
      ]}
      onChange={handleSelectOrg}
    />
  )
}

function SummaryStrip({ snapshot }: { snapshot: WorkflowSnapshot }) {
  const { running, queued, currentFailing, repos } = snapshot.counts
  const activeCount = running + queued

  return (
    <Grid columns={3} gap="xs">
      <Box border background="card" padding="sm" radius="md" gap="none">
        <Text size="xs" muted>
          Active
        </Text>
        <Text size="md" weight="semibold" tone={activeCount > 0 ? 'accent' : 'neutral'}>
          {String(activeCount)}
        </Text>
      </Box>

      <Box border background="card" padding="sm" radius="md" gap="none">
        <Text size="xs" muted>
          Failed
        </Text>
        <Text size="md" weight="semibold" tone={currentFailing > 0 ? 'danger' : 'neutral'}>
          {String(currentFailing)}
        </Text>
      </Box>

      <Box border background="card" padding="sm" radius="md" gap="none">
        <Text size="xs" muted>
          Repos
        </Text>
        <Text size="md" weight="semibold">
          {String(repos)}
        </Text>
      </Box>
    </Grid>
  )
}

function JobBreakdown({ run }: { run: WorkflowRun }) {
  const loadingId = read(jobsLoadingRunIdAtom)
  const jobs = read(jobsByRunAtom)[run.id]
  const error = read(jobsErrorByRunAtom)[run.id]

  if (loadingId === run.id && !jobs) {
    return (
      <Row gap="xs" align="center">
        <Spinner label="Fetching jobs..." labelHidden />
        <Text size="xs" muted>
          Fetching jobs...
        </Text>
      </Row>
    )
  }

  if (error) {
    return (
      <Text size="xs" tone="danger">
        {error}
      </Text>
    )
  }

  if (!jobs || jobs.length === 0) {
    return (
      <Text size="xs" muted>
        No jobs reported yet.
      </Text>
    )
  }

  return (
    <Stack gap="xs">
      <Separator />
      {jobs.map((job) => {
        const highlightSteps = job.steps.filter((s) => s.category === 'failed' || s.category === 'running')
        return (
          <Stack key={job.id} gap="none">
            <Row justify="between" align="center" gap="xs">
              <Text size="xs" weight="medium" truncate>
                {job.name}
              </Text>
              <StatusBadge category={job.category} conclusion={job.conclusion} />
            </Row>
            <Text size="xs" muted truncate>
              {runnerLabel(job)}
            </Text>
            {highlightSteps.map((step) => (
              <Text key={`${job.id}-${step.number}`} size="xs" tone={statusTone(step.category)} truncate>
                {`• Step ${step.number}: ${step.name}`}
              </Text>
            ))}
          </Stack>
        )
      })}
    </Stack>
  )
}

function RunCard({ run }: { run: WorkflowRun }) {
  const expanded = read(expandedRunIdAtom) === run.id
  const busy = read(actionBusyRunIdAtom) === run.id
  const isActive = run.category === 'running' || run.category === 'queued'

  return (
    <Box border background="card" padding="sm" radius="md" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <StatusBadge category={run.category} conclusion={run.conclusion} />
          <Text size="sm" weight="semibold" truncate>
            {run.projectName}
          </Text>
        </Row>
        <RelativeTime at={run.updatedAtMs || run.createdAtMs} format="short" muted />
      </Row>

      <Row justify="between" align="center" gap="xs">
        <Text size="xs" weight="medium" truncate>
          {run.runNumber > 0 ? `${run.name} #${run.runNumber}` : run.name}
        </Text>
        {run.matchesOpenBranch ? <Badge tone="accent">Open branch</Badge> : null}
      </Row>

      <Text size="xs" muted truncate>
        {`${run.branch ?? '—'} · ${run.displayTitle}`}
      </Text>

      <Row justify="between" align="center" gap="xs">
        <Button
          size="xs"
          variant="ghost"
          icon={expanded ? 'collapse' : 'expand'}
          onPress={() => handleToggleJobs(run)}
        >
          {expanded ? 'Hide jobs' : 'Show jobs'}
        </Button>

        <Row gap="xs" align="center">
          {isActive ? (
            <IconButton
              size="xs"
              variant="ghost"
              tone="warning"
              icon="stop"
              label="Cancel run"
              tooltip="Cancel this workflow run"
              disabled={busy}
              onPress={() => handleCancel(run)}
            />
          ) : null}
          {run.category === 'failed' ? (
            <IconButton
              size="xs"
              variant="ghost"
              tone="accent"
              icon="refresh"
              label="Re-run failed jobs"
              tooltip="Re-run failed jobs"
              disabled={busy}
              onPress={() => handleRerun(run, true)}
            />
          ) : null}
          <IconButton
            size="xs"
            variant="ghost"
            icon="open-external"
            label="Open on GitHub"
            tooltip="Open the run on GitHub"
            onPress={() => shell.openExternal(run.htmlUrl)}
          />
        </Row>
      </Row>

      {expanded ? <JobBreakdown run={run} /> : null}
    </Box>
  )
}

function ActiveRunsTab({ snapshot }: { snapshot: WorkflowSnapshot }) {
  if (snapshot.counts.repos === 0) {
    return <NoRepos snapshot={snapshot} />
  }

  const activeRuns = snapshot.runs
    .filter((r) => r.category === 'running' || r.category === 'queued')
    .slice(0, 40)

  if (activeRuns.length === 0) {
    return (
      <Callout tone="neutral" icon="check" title="No active workflows">
        <Text size="xs" muted>
          {`Nothing is running or queued in ${countRepos(snapshot.counts.repos)}.`}
        </Text>
      </Callout>
    )
  }

  return (
    <Stack gap="xs">
      {activeRuns.map((run) => (
        <RunCard key={run.id} run={run} />
      ))}
    </Stack>
  )
}

function FailedRunsTab({ snapshot }: { snapshot: WorkflowSnapshot }) {
  if (snapshot.counts.repos === 0) {
    return <NoRepos snapshot={snapshot} />
  }

  const failedRuns = snapshot.runs
    .filter((r) => r.category === 'failed' && r.isLatestForKey)
    .slice(0, 40)

  if (failedRuns.length === 0) {
    return (
      <Callout tone="success" icon="check" title="No failed workflows">
        <Text size="xs" muted>
          {`No current failures in ${countRepos(snapshot.counts.repos)}.`}
        </Text>
      </Callout>
    )
  }

  return (
    <Stack gap="xs">
      {failedRuns.map((run) => (
        <RunCard key={run.id} run={run} />
      ))}
    </Stack>
  )
}

function AllRunsTab({ snapshot }: { snapshot: WorkflowSnapshot }) {
  const rawSelectedRepo = read(selectedRepoAtom)
  const selectedRepo = snapshot.repos.some((r) => r.repoFullName === rawSelectedRepo) ? rawSelectedRepo : 'all'
  const statusFilter = read(statusFilterAtom)
  const onlyOpenBranches = read(onlyOpenBranchesAtom)

  const repoOptions = [
    { value: 'all', label: 'All repositories' },
    ...snapshot.repos.map((r) => ({ value: r.repoFullName, label: r.projectName }))
  ]

  const statusOptions = [
    { value: 'all', label: 'All statuses' },
    { value: 'active', label: 'Running / queued' },
    { value: 'failed', label: 'Failed' },
    { value: 'success', label: 'Succeeded' },
    { value: 'cancelled', label: 'Cancelled' }
  ]

  const filtered = snapshot.runs
    .filter((run) => {
      if (selectedRepo !== 'all' && run.repoFullName !== selectedRepo) return false
      if (onlyOpenBranches && !run.matchesOpenBranch) return false
      if (statusFilter === 'active') return run.category === 'running' || run.category === 'queued'
      if (statusFilter === 'failed') return run.category === 'failed'
      if (statusFilter === 'success') return run.category === 'success'
      if (statusFilter === 'cancelled') return run.category === 'cancelled'
      return true
    })
    .slice(0, 40)

  return (
    <Stack gap="sm">
      <Grid columns={2} gap="xs">
        <Select
          label="Filter by repository"
          labelHidden
          value={selectedRepo}
          options={repoOptions}
          onChange={(val) => set(selectedRepoAtom, val)}
        />
        <Select
          label="Filter by status"
          labelHidden
          value={statusFilter}
          options={statusOptions}
          onChange={(val) => set(statusFilterAtom, val)}
        />
      </Grid>

      <Switch
        label="Only branches open in Orca"
        checked={onlyOpenBranches}
        onChange={(checked) => set(onlyOpenBranchesAtom, checked)}
      />

      {filtered.length === 0 ? (
        <EmptyState
          icon="filter"
          title="No matching runs"
          description="Try another repository or status filter."
        />
      ) : (
        <Stack gap="xs">
          {filtered.map((run) => (
            <RunCard key={run.id} run={run} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function RepoCard({ repo }: { repo: RepoSummary }) {
  const latest = repo.latestRun

  return (
    <Box border background="card" padding="sm" radius="md" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Text size="sm" weight="semibold" truncate>
            {repo.projectName}
          </Text>
          {repo.isFocused ? <Badge tone="accent">Focused</Badge> : null}
        </Row>
        {latest ? (
          <StatusBadge category={latest.category} conclusion={latest.conclusion} />
        ) : (
          <Badge tone="neutral">No runs</Badge>
        )}
      </Row>

      <Text size="xs" muted truncate>
        {repo.openBranches.length > 0
          ? `${repo.repoFullName} · Open: ${repo.openBranches.join(', ')}`
          : repo.repoFullName}
      </Text>

      {repo.error ? (
        <Text size="xs" tone="danger">
          {repo.error}
        </Text>
      ) : null}

      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" icon="filter" onPress={() => handleFilterByRepo(repo.repoFullName)}>
          Show runs
        </Button>
        <IconButton
          size="xs"
          variant="ghost"
          icon="open-external"
          label="Open Actions on GitHub"
          tooltip="Open GitHub Actions for this repository"
          onPress={() => shell.openExternal(`https://github.com/${repo.repoFullName}/actions`)}
        />
      </Row>
    </Box>
  )
}

function ReposTab({ snapshot }: { snapshot: WorkflowSnapshot }) {
  if (snapshot.repos.length === 0) {
    return (
      <NoRepos snapshot={snapshot} />
    )
  }

  return (
    <Stack gap="xs">
      {snapshot.repos.map((repo) => (
        <RepoCard key={repo.repoFullName} repo={repo} />
      ))}
    </Stack>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const refreshing = read(refreshingAtom)
  const activeTab = read(activeTabAtom)
  const actionError = read(actionErrorAtom)
  const selectedOrgId = snapshot?.selectedOrgId ?? read(selectedOrgAtom)
  const availableOrgs = snapshot?.availableOrgs ?? []
  // Nothing could be read: show the reason only, never "nothing is running".
  const unread = Boolean(
    snapshot && snapshot.runs.length === 0 && (snapshot.authStatus !== 'ok' || (actionError && snapshot.counts.repos === 0))
  )

  return (
    <Stack gap="md">
      <HeaderBar snapshot={snapshot} refreshing={refreshing} />
      <OrgSelector orgs={availableOrgs} selectedOrgId={selectedOrgId} />

      {actionError ? (
        <Callout tone="warning" icon="warning" title="Could not fetch everything">
          <Stack gap="sm">
            <Text size="xs">{actionError}</Text>
            <Row gap="xs">
              <Button size="xs" variant="ghost" icon="refresh" onPress={handleRefresh} disabled={refreshing}>
                Try again
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {!snapshot ? (
        <Box border background="card" padding="lg" radius="lg" align="center" gap="sm">
          {refreshing ? (
            <>
              <Spinner label="Loading GitHub Workflows..." />
              <Text muted size="xs">
                Reading repositories and workflow runs...
              </Text>
            </>
          ) : (
            <EmptyState
              icon="layers"
              title="No workflows fetched yet"
              description="Select Fetch now to read active and failed workflows for your open repositories."
            >
              <Button icon="refresh" onPress={handleRefresh}>
                Fetch now
              </Button>
            </EmptyState>
          )}
        </Box>
      ) : (
        <>
          {snapshot.authStatus !== 'ok' ? (
            <Callout
              tone="warning"
              icon="warning"
              title={snapshot.authStatus === 'missing_gh' ? 'GitHub CLI not found' : 'GitHub CLI is not signed in'}
            >
              <Stack gap="sm">
                <Text size="xs">{snapshot.authError ?? 'Run "gh auth login" in a terminal.'}</Text>
                <Row gap="xs">
                  <Button size="xs" variant="ghost" icon="refresh" onPress={handleRefresh} disabled={refreshing}>
                    Try again
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : null}

          {unread ? null : <SummaryStrip snapshot={snapshot} />}

          {unread ? null : (
            <Tabs
              label="Workflow views"
              value={activeTab}
              onChange={(val) =>
                set(activeTabAtom, val === 'failed' || val === 'all' || val === 'repos' ? val : 'active')
              }
            >
              <Tab value="active" label="Active" icon="layers">
                <ActiveRunsTab snapshot={snapshot} />
              </Tab>
              <Tab value="failed" label="Failed" icon="warning">
                <FailedRunsTab snapshot={snapshot} />
              </Tab>
              <Tab value="all" label="All" icon="branch">
                <AllRunsTab snapshot={snapshot} />
              </Tab>
              <Tab value="repos" label="Repos" icon="folder">
                <ReposTab snapshot={snapshot} />
              </Tab>
            </Tabs>
          )}

          <Separator />
          <Row justify="between" align="center">
            <Text muted size="xs">
              Updated <RelativeTime at={snapshot.fetchedAt} format="short" muted />
            </Text>
            <Text muted size="xs">
              {snapshot.counts.running + snapshot.counts.queued > 0 ? 'Polling every 30 s' : 'Background polling on'}
            </Text>
          </Row>
        </>
      )}
    </Stack>
  )
}
