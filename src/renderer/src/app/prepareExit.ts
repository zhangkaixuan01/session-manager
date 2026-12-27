import { api, type ExitStatus } from '../api'
import { startExit, finishExit } from './exitState'

export type Confirmation = ExitStatus & { changed?: boolean; reason: string }
export class SaveFailure extends Error {
  constructor(
    readonly ticket: Confirmation,
    error: unknown
  ) {
    super(String(error))
  }
}

export async function releaseExit() {
  try {
    return await api.cancelExit()
  } finally {
    finishExit()
  }
}

export type PrepareExit = (
  confirmed?: Confirmation,
  discard?: boolean
) => Promise<Confirmation | null>

// Return a new confirmation whenever activity changed, even if a short
// command completed between snapshots. Keep the native gate sealed on success.
export async function prepareExit(
  flush: () => Promise<void>,
  describe: (status: ExitStatus) => string,
  confirmed?: Confirmation,
  discard = false
): Promise<Confirmation | null> {
  startExit()
  let sealed = false
  async function inspect(changed = false): Promise<Confirmation> {
    const status = await api.exitStatus()
    return { ...status, changed, reason: describe(status) }
  }
  try {
    const current = await inspect()
    if (confirmed && confirmed.revision !== current.revision) return { ...current, changed: true }
    if (!confirmed && current.busy) return current
    const save = async () => {
      if (discard) return
      try {
        await flush()
      } catch (err) {
        throw new SaveFailure(current, err)
      }
    }
    await save()
    sealed = await api.beginExit(current.revision, !!confirmed)
    if (!sealed) return await inspect(true)
    // Inputs in the document or todo editor during the native process check
    // also belong to this snapshot. The writers skip unchanged data.
    await save()
    return null
  } catch (error) {
    if (sealed) {
      const revision = await releaseExit()
      if (error instanceof SaveFailure) error.ticket.revision = revision
    }
    throw error
  } finally {
    if (!sealed) finishExit()
  }
}
